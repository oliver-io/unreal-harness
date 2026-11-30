/**
 * TCP client to the Unreal editor's C++ bridge — the Bun port of
 * `src/MCP/server.py::UnrealConnection`.
 *
 * Behaviour:
 *   - **Connection-per-command**: open → send one JSON command → read the reply
 *     → close. No long-lived socket.
 *   - **Line framing** (plugin protocol 5, `./framing.ts`): a command is one line
 *     of compact JSON ended by a line feed, and so is the reply; each side parses
 *     only once the terminator has arrived. Against an OLDER plugin — which still
 *     parses partial buffers, and whose JSON reader crashes the editor on a buffer
 *     that ends on a backslash — replies are read the old way (parse when it looks
 *     complete) and a command that could hit that crash is refused before it is
 *     sent. The plugin's level is learned from every `mcp_status` reply.
 *   - **Boot gate**: real commands wait until the editor reports interactive
 *     (`mcp_status.ready == true`); `ping`/`mcp_status` bypass. A command that
 *     arrives mid-boot PENDS here instead of crashing the editor.
 *   - **Retry with exponential backoff** on transport errors.
 *   - **Large-op timeouts** for known slow commands.
 */

import { config } from "../config.ts";
import { envelopeError, isRecord, type Envelope } from "./envelope.ts";
import { buildInProgress } from "../build/lock.ts";
import { ErrorCode } from "./errors.ts";
import {
  FrameError,
  LINE_FRAMING_PROTOCOL,
  ResponseDecoder,
  encodeCommandFrame,
  legacyPluginCrashRisk,
} from "./framing.ts";

/**
 * A transport failure that occurred AFTER the command payload was written to the
 * socket. Such a command may already be executing in the editor, so it must NOT be
 * retried (re-sending a non-idempotent mutator duplicates it). See GAP-003.
 */
class PostSendError extends Error {
  /**
   * `timeout` — our receive timer fired (the editor may still be working);
   * `dropped` — the socket closed / errored before a complete reply arrived.
   */
  constructor(
    message: string,
    readonly kind: "timeout" | "dropped",
  ) {
    super(message);
    this.name = "PostSendError";
  }
}

/** Per-call transport options. */
export interface SendOptions {
  /**
   * The command is a pure read: re-sending it cannot duplicate a side effect.
   * Set ONLY from an explicit per-tool declaration (`bridgeTool` derives it from
   * `readOnlyHint && idempotentHint`) — never inferred from a name. Default
   * false. When true, a connection DROPPED after the payload was sent is retried
   * with backoff (a receive TIMEOUT is still not retried: the read may be running
   * on the editor's game thread, and re-sending would queue a second copy).
   */
  idempotent?: boolean;
  /**
   * How long the editor bridge may wait for the game thread to run THIS command,
   * overriding the per-command default ({@link waitBudgetFor}). Sent on the wire as
   * the top-level `wait_budget_ms`; our own receive timer is set a little later
   * ({@link RECV_MARGIN_MS}) so the bridge's explicit answer arrives first.
   */
  waitBudgetMs?: number;
}

const MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 5000;
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_RECV_TIMEOUT_MS = 30_000;
const LARGE_OP_RECV_TIMEOUT_MS = 300_000;

// Boot gate (see docs/DEBUGGING.md). The bridge's TCP listener binds during
// editor subsystem init — it accepts connections long before the editor is
// interactive. Dispatching a real command into that window crashes startup.
const READINESS_TIMEOUT_MS = 120_000;
const READINESS_POLL_BASE_MS = 500;
const READINESS_POLL_MAX_MS = 3_000;

/**
 * Commands that bypass the boot gate: the probe itself, the liveness check, and
 * the modal-dialog dismissal (answered on the bridge's network thread; a dialog
 * raised during startup is exactly what keeps the editor from ever becoming ready).
 */
const GATE_BYPASS = new Set(["mcp_status", "ping", "editor_modal_dismiss"]);

/** Status probes: not counted as occupying the bridge ({@link UnrealConnection.occupancy}). */
const PROBE_COMMANDS = new Set(["mcp_status", "ping"]);

/**
 * The editor bridge serves ONE connection at a time on one thread, and that thread
 * waits for the game thread to finish the command it is serving (up to the
 * command's wait budget — `editor_python_run` with `timeout_ms: 480000` holds it
 * for up to 8 min). While it does, no other connection is answered: an `mcp_status`
 * probe sits in the listen backlog until its receive timer fires, or is refused
 * once the backlog is full. To a prober that is indistinguishable from a dead
 * editor — unless it knows the bridge is busy serving a command of ours.
 *
 *   inFlight — commands this server has on the wire right now (payload sent, no
 *              reply / error / timeout yet).
 *   settled  — a running count of such commands that have finished. A prober takes
 *              it before probing and compares after: a change means the bridge was
 *              occupied for part of the probe even if nothing is in flight now.
 * Only commands whose connection OPENED are counted, so traffic to an editor that
 * is really gone (connections refused) never counts as occupancy.
 */
export interface BridgeOccupancy {
  inFlight: number;
  settled: number;
}

// Commands that need the long receive timeout (canonical wire names). A miss
// only costs the default 30s timeout instead of 300s.
const LARGE_OPERATION_COMMANDS = new Set([
  "material_get_available",
  "asset_list",
  "asset_save",
  "asset_fixup_redirectors",
  "asset_bake_dynamic_to_static_mesh",
  "asset_import_mesh",
  "asset_textures_import",
  "editor_build_game_target",
  "pie_start",
  "pie_stop",
  "material_read",
  "material_read_instance",
  "material_instance_set_parameter",
  "material_reparent_instance",
  "editor_live_coding_compile",
]);

// GAP-060: editor_live_coding_compile no longer blocks the bridge. The editor
// returns a `live_coding_in_progress` ticket immediately (the compile runs on the
// editor game thread) and stays responsive to mcp_status. We drive the compile to
// completion here: kick → poll mcp_status until it clears → retrieve the result.
const LIVE_CODING_COMMAND = "editor_live_coding_compile";
const LIVE_CODING_POLL_MS = 1_500;
const LIVE_CODING_DRIVE_TIMEOUT_MS = 600_000; // 10 min ceiling (matches the old C++ wait)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True if an envelope is the live-coding "still compiling" ticket. */
function isLiveCodingTicket(env: Envelope): boolean {
  const result = isRecord(env) ? env.result : undefined;
  return isRecord(result) && result.live_coding_in_progress === true;
}

/** Read mcp_status's live_coding_in_progress flag (undefined if absent/unreachable). */
function liveCodingInProgress(env: Envelope): boolean | undefined {
  const result = isRecord(env) ? env.result : undefined;
  if (isRecord(result) && typeof result.live_coding_in_progress === "boolean") {
    return result.live_coding_in_progress;
  }
  return undefined;
}

const recvTimeoutFor = (command: string): number =>
  LARGE_OPERATION_COMMANDS.has(command)
    ? LARGE_OP_RECV_TIMEOUT_MS
    : DEFAULT_RECV_TIMEOUT_MS;

/**
 * The bridge has ONE thread: it accepts a connection, hands the command to the
 * editor's game thread and waits for the result. If that wait were unbounded, a
 * command that stalls the game thread (a Python script, a synchronous asset load)
 * would keep the bridge from answering anything — `mcp_status` included — long
 * after our receive timer gave up on it. So every command carries a wait budget:
 * when it runs out the bridge answers explicitly (`engine_busy` if the command
 * never started, `timeout` if it is still running) and goes back to accepting
 * connections. The budget ends {@link RECV_MARGIN_MS} before our receive timer, so
 * that answer — not a bare socket timeout — is what the caller sees.
 *
 * Needs plugin protocol 4; an older plugin ignores the field and waits unbounded,
 * exactly as before.
 */
export const RECV_MARGIN_MS = 2_500;
const MIN_WAIT_BUDGET_MS = 1_000;

/**
 * Commands whose reply does not come from one game-thread wait — the bridge keeps
 * working on its own thread after the handler returned (screenshots are confirmed
 * by polling for the output file, up to 12 s) or answers without the game thread.
 * Their budget must leave room for that second stage inside the receive timeout.
 */
const POST_HANDLER_WORK_MS: Record<string, number> = {
  editor_screenshot: 13_000,
  pie_capture_from_pose: 13_000,
};

/** Default game-thread wait budget for a command (ms). */
export function waitBudgetFor(command: string): number {
  const afterHandler = POST_HANDLER_WORK_MS[command] ?? 0;
  return Math.max(MIN_WAIT_BUDGET_MS, recvTimeoutFor(command) - RECV_MARGIN_MS - afterHandler);
}

export class UnrealConnection {
  // Sticky boot-gate cache: once the editor reports interactive we stop probing
  // (zero steady-state overhead). Reset whenever a transport error suggests the
  // editor went away, so a restart re-arms the gate.
  private editorReady = false;

  /**
   * The connected plugin's protocol level, from the last `mcp_status` reply that
   * passed through this connection (a reply without the field is level 1); null
   * until one has. It decides how replies are framed and whether a large command
   * is safe to send (`./framing.ts`). The boot gate probes `mcp_status` before the
   * first real command and again after any transport failure, so it is known for
   * every gated command and re-learned when the editor restarts.
   */
  private pluginProtocolSeen: number | null = null;

  /** See {@link pluginProtocolSeen}. */
  get pluginProtocol(): number | null {
    return this.pluginProtocolSeen;
  }

  /** Commands (not status probes) whose payload is on the wire and whose reply has not arrived. */
  private commandsInFlight = 0;
  /** How many such commands have finished (reply, error or timeout) since this connection was made. */
  private commandsSettled = 0;

  /**
   * Is the bridge's single thread occupied by a command THIS server sent? See
   * {@link BridgeOccupancy}. Status probes (`mcp_status`, `ping`) are not counted:
   * they are what a caller of this method is about to send.
   */
  occupancy(): BridgeOccupancy {
    return { inFlight: this.commandsInFlight, settled: this.commandsSettled };
  }

  constructor(
    private readonly host: string = config.bridgeHost,
    private readonly port: number = config.bridgePort,
  ) {}

  /**
   * Send a command and return the bridge envelope. Real commands pass the boot
   * gate first; transport failures retry with backoff. Never throws — transport
   * problems are returned as error envelopes, matching the Python contract.
   */
  async sendCommand(
    command: string,
    params: Record<string, unknown> = {},
    opts: SendOptions = {},
  ): Promise<Envelope> {
    if (!GATE_BYPASS.has(command)) {
      const gate = await this.awaitEditorReady();
      if (gate === "engine_unavailable") {
        // Contextualize: if a C++ build is running, the editor is SUPPOSED to be
        // down (a build recompiles with the editor closed). Say so explicitly so
        // agents don't mistake it for a crashed session.
        const build = buildInProgress();
        if (build) {
          return envelopeError(
            `Editor not reachable on ${this.host}:${this.port} because a C++ build ` +
              `is in progress: ${build.label} (pid ${build.pid}` +
              `${build.target ? `, target ${build.target}` : ""}), started ` +
              `${Math.round(build.held_ms / 1000)}s ago. This is EXPECTED during a ` +
              `build, NOT a crashed session — the editor returns once the build finishes.`,
            {
              code: "engine_busy",
              hint:
                "Poll build_status until build.in_progress is false (and the editor " +
                "is relaunched), then retry. Non-editor work can proceed meanwhile.",
            },
          );
        }
        return envelopeError(
          `Failed to connect to Unreal Engine — editor not running or not ` +
            `reachable on ${this.host}:${this.port}.`,
        );
      }
      if (gate === "timeout") {
        return envelopeError(
          `Editor still initializing after ${READINESS_TIMEOUT_MS / 1000}s; ` +
            `command '${command}' was not dispatched.`,
          {
            code: "editor_not_ready",
            hint:
              "The editor had not finished booting. Retry once it is " +
              "interactive (mcp_status result.ready == true).",
          },
        );
      }
    }

    // GAP-060: the live-coding compile is non-blocking on the wire — drive it
    // (kick → poll mcp_status → retrieve) instead of one long round-trip. The
    // `__lc_internal` guard lets the driver issue raw kick/retrieve calls through
    // dispatch() without recursing back into the driver.
    if (command === LIVE_CODING_COMMAND && params.__lc_internal !== true) {
      return this.driveLiveCodingCompile(params);
    }

    return this.dispatch(command, params, opts);
  }

  /**
   * The transport retry loop: up to MAX_RETRIES connect-phase retries, with the
   * GAP-003 post-send non-retry rule. One open→send→read→close per attempt.
   * Boot gate is the caller's responsibility (sendCommand handles it).
   */
  private async dispatch(
    command: string,
    params: Record<string, unknown>,
    opts: SendOptions = {},
  ): Promise<Envelope> {
    const refusal = await this.refuseUnsendable(command, params);
    if (refusal) return refusal;

    let lastError = "";
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await this.sendCommandOnce(command, params, opts.waitBudgetMs);
      } catch (err) {
        if (err instanceof FrameError) {
          // Raised while ENCODING (nothing was sent): not a transport problem, no retry.
          return unsendable(command, err);
        }
        // GAP-003: only CONNECT-phase failures (the payload never reached the editor)
        // are safe to retry. Once the payload is on the wire, the editor may already be
        // executing the command — re-sending a non-idempotent mutator (e.g.
        // asset_import_mesh) duplicates it and has crashed the editor (TaskGraph
        // RecursionGuard). A post-send failure (recv timeout, socket drop after send)
        // surfaces as an error envelope instead of a retry.
        if (err instanceof PostSendError) {
          this.editorReady = false;
          // A declared-idempotent READ whose connection was dropped mid-flight is
          // safe to re-send (nothing to duplicate) — retry it with backoff. The
          // bridge serves one connection at a time and can drop one under load
          // without ever running the command; a later attempt succeeds.
          if (opts.idempotent === true && err.kind === "dropped") {
            lastError = err.message;
            if (attempt < MAX_RETRIES) {
              await sleep(backoff(attempt));
              continue;
            }
            return envelopeError(
              `Read command '${command}' lost its connection ${MAX_RETRIES + 1} times ` +
                `(${err.message}). It is read-only, so it was retried each time.`,
              {
                code: "engine_busy",
                hint:
                  "The editor bridge kept dropping the connection before replying. Check build_status / " +
                  "mcp_status; if the editor is up, re-issue the read (it has no side effects).",
              },
            );
          }
          return envelopeError(
            `Command '${command}' did not return a response in time (${err.message}). ` +
              `The payload was sent and may still be executing in the editor — it was NOT ` +
              `retried to avoid duplicate execution of a non-idempotent command.`,
            {
              code: "engine_busy",
              hint:
                "The editor did not respond before the receive timeout and the command was not retried " +
                "(it may still be executing). For heavy ops (imports, builds) it may have succeeded despite " +
                "the timeout — verify editor state before re-issuing. Reads can be safely re-called.",
            },
          );
        }
        lastError = err instanceof Error ? err.message : String(err);
        this.editorReady = false; // transport failed → re-arm the gate
        if (attempt < MAX_RETRIES) {
          await sleep(backoff(attempt));
        }
      }
    }
    return envelopeError(
      `Command failed after ${MAX_RETRIES + 1} attempts: ${lastError}`,
    );
  }

  /**
   * The checks that must pass before a command's bytes go on the wire. Null = send it.
   *
   *   1. It must fit in one frame (the plugin refuses more than 16 MB per command).
   *   2. Against a plugin below protocol 5 it must not be able to hit the partial-parse
   *      crash ({@link legacyPluginCrashRisk}). The level is re-read first when the
   *      cached one says "old": the editor may have been relaunched with a rebuilt
   *      plugin since, without a transport error ever telling us.
   */
  private async refuseUnsendable(
    command: string,
    params: Record<string, unknown>,
  ): Promise<Envelope | null> {
    let frame: Uint8Array;
    try {
      frame = encodeCommandFrame({ type: command, params, wait_budget_ms: LARGE_OP_RECV_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof FrameError) return unsendable(command, err);
      throw err;
    }
    if (legacyPluginCrashRisk(frame) === null) return null;
    if (this.pluginProtocolSeen !== null && this.pluginProtocolSeen >= LINE_FRAMING_PROTOCOL) return null;

    try {
      await this.sendCommandOnce("mcp_status", {});
    } catch {
      return null; // unreachable editor: let the real attempt report it
    }
    const level = this.pluginProtocolSeen ?? 1;
    if (level >= LINE_FRAMING_PROTOCOL) return null;

    return envelopeError(
      `Command '${command}' was NOT sent: ${legacyPluginCrashRisk(frame)}. The loaded editor plugin is ` +
        `protocol ${level}; protocol ${LINE_FRAMING_PROTOCOL} frames every command and is not affected.`,
      {
        code: ErrorCode.FEATURE_DISABLED,
        hint:
          "Rebuild the UnrealMCP plugin and relaunch the editor. Until then keep the command small: for " +
          "editor_python_run write the script to a file and pass `file` instead of `source`; for other " +
          "tools pass less text per call.",
      },
    );
  }

  /**
   * Drive a non-blocking live-coding compile to completion (GAP-060). The editor
   * kicks the compile onto its game thread and answers immediately with a
   * `live_coding_in_progress` ticket, staying responsive to mcp_status throughout.
   * We poll mcp_status until the compile clears, then collect the real result with
   * a `poll:true` retrieval — returning the SAME final envelope a caller saw before
   * (success/NoChanges/failure), so the tool surface is unchanged.
   */
  private async driveLiveCodingCompile(
    params: Record<string, unknown>,
  ): Promise<Envelope> {
    const kick = await this.dispatch(LIVE_CODING_COMMAND, {
      ...params,
      __lc_internal: true,
    });
    // If the kick was not a "compiling" ticket, it's a transport error envelope
    // (editor unreachable) or an immediate result — return it as-is.
    if (!isLiveCodingTicket(kick)) return kick;

    const deadline = Date.now() + LIVE_CODING_DRIVE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(LIVE_CODING_POLL_MS);
      const status = await this.dispatch("mcp_status", {});
      // mcp_status is answered purely on the editor's server thread, so a
      // transport error here (after dispatch's own retries) means the editor
      // actually went away mid-compile — surface it instead of polling forever.
      if (status.status === "error") {
        return envelopeError(
          "Editor became unreachable during a live-coding compile — it may have " +
            "crashed (a failed Live Coding patch can take the editor down). " +
            `Last status error: ${typeof status.error === "string" ? status.error : "unknown"}`,
          { code: "engine_busy", hint: "Check the editor process and MCP_Unified.log (LIVECODING)." },
        );
      }
      if (liveCodingInProgress(status) === false) break; // compile cleared
    }

    // Collect the stored result. poll:true never starts a new compile.
    return this.dispatch(LIVE_CODING_COMMAND, { poll: true, __lc_internal: true });
  }

  /**
   * One open→send→read→close round-trip. Resolves with the parsed envelope, or
   * rejects on a transport error / timeout so the caller can retry.
   */
  private sendCommandOnce(
    command: string,
    params: Record<string, unknown>,
    waitBudgetOverrideMs?: number,
  ): Promise<Envelope> {
    // An explicit budget (a caller-chosen timeout) moves the receive timer with it;
    // otherwise the budget is derived from the command's receive timeout.
    const waitBudget =
      waitBudgetOverrideMs !== undefined
        ? Math.max(MIN_WAIT_BUDGET_MS, Math.round(waitBudgetOverrideMs))
        : waitBudgetFor(command);
    const recvTimeout =
      waitBudgetOverrideMs !== undefined
        ? waitBudget + RECV_MARGIN_MS + (POST_HANDLER_WORK_MS[command] ?? 0)
        : recvTimeoutFor(command);
    // `wait_budget_ms` sits next to `type` / `params`, not inside params: it is
    // transport metadata, and an older plugin simply ignores an unknown top-level key.
    // One line of JSON + a line feed (throws FrameError when it cannot be a frame).
    const frame = encodeCommandFrame({ type: command, params, wait_budget_ms: waitBudget });
    // Replies are line-framed from plugin protocol 5. `mcp_status` is how the level is
    // learned, so it is always read the tolerant way (which reads either kind).
    const decoder = new ResponseDecoder(
      command !== "mcp_status" && (this.pluginProtocolSeen ?? 0) >= LINE_FRAMING_PROTOCOL ? "line" : "legacy",
    );

    // The socket callbacks below are object-literal methods: `this` there is not the connection.
    const self = this;
    return new Promise<Envelope>((resolve, reject) => {
      let settled = false;
      let written = 0;
      // GAP-003: once the payload is written, any later failure must NOT trigger a
      // retry (the command may be executing). Tracked so fail() can pick the error type.
      let payloadSent = false;
      // Counted in occupancy() from the moment the bridge has the command until it settles.
      let occupying = false;
      let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;

      // A recv timeout always means the payload was already sent → non-retryable.
      const overall = setTimeout(() => fail(`recv timeout after ${recvTimeout}ms`, "timeout"), recvTimeout);
      const connectTimer = setTimeout(
        () => fail(`connect timeout after ${CONNECT_TIMEOUT_MS}ms`),
        CONNECT_TIMEOUT_MS,
      );

      const cleanup = () => {
        clearTimeout(overall);
        clearTimeout(connectTimer);
        if (occupying) {
          occupying = false;
          self.commandsInFlight -= 1;
          self.commandsSettled += 1;
        }
        try {
          socket?.end();
        } catch {
          /* already closed */
        }
      };

      const done = (env: Envelope) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(env);
      };

      const fail = (msg: string, kind: "timeout" | "dropped" = "dropped") => {
        if (settled) return;
        settled = true;
        cleanup();
        // A failure after the payload was sent is a PostSendError regardless of which
        // callback reported it (recv timeout, socket error, or a post-send close) —
        // non-retryable unless the caller declared the command an idempotent read.
        reject(kind === "timeout" || payloadSent ? new PostSendError(msg, kind) : new Error(msg));
      };

      /** A complete reply arrived: remember the plugin's level, hand the envelope back. */
      const complete = (value: unknown) => {
        const env = normalizeEnvelope(value);
        if (command === "mcp_status" && env.status === "success" && isRecord(env.result)) {
          this.pluginProtocolSeen = typeof env.result.protocol === "number" ? env.result.protocol : 1;
        }
        done(env);
      };

      /**
       * Write the rest of the frame. A Bun TCP socket does not queue what the
       * kernel would not take: `write` returns how many bytes went out, and the
       * remainder has to be re-offered on `drain` — otherwise a command larger
       * than the socket buffer would be silently cut short.
       */
      const flush = (s: { write(data: Uint8Array): number }) => {
        while (written < frame.length) {
          const n = s.write(frame.subarray(written));
          if (!(n > 0)) return; // back-pressure (0) or closed (-1): drain / close decides
          written += n;
        }
      };

      Bun.connect({
        hostname: this.host,
        port: this.port,
        socket: {
          open(s) {
            clearTimeout(connectTimer);
            payloadSent = true;
            if (!settled && !PROBE_COMMANDS.has(command)) {
              occupying = true;
              self.commandsInFlight += 1;
            }
            flush(s);
          },
          drain(s) {
            flush(s);
          },
          data(_s, data) {
            if (settled) return;
            try {
              const out = decoder.push(data);
              if (out.state === "done") complete(out.value);
            } catch (err) {
              fail(err instanceof Error ? err.message : String(err));
            }
          },
          close() {
            // Remote closed. A legacy reply may be complete without having looked it;
            // a line-framed reply without its terminator is truncated.
            if (settled) return;
            const out = decoder.end();
            if (out.state === "done") complete(out.value);
            else fail("connection closed before a complete response");
          },
          error(_s, err) {
            fail(err instanceof Error ? err.message : String(err));
          },
          connectError(_s, err) {
            fail(err instanceof Error ? err.message : String(err));
          },
        },
      })
        .then((s) => {
          socket = s;
        })
        .catch((err) => fail(err instanceof Error ? err.message : String(err)));
    });
  }

  // ── boot gate ──────────────────────────────────────────────────────

  /**
   * Hold until the editor is interactive, proves unreachable, or we exhaust the
   * patience budget. Never dispatches the real command.
   */
  private async awaitEditorReady(): Promise<"ready" | "engine_unavailable" | "timeout"> {
    if (this.editorReady) return "ready";

    const deadline = Date.now() + READINESS_TIMEOUT_MS;
    let delay = READINESS_POLL_BASE_MS;
    while (true) {
      let ready: boolean;
      try {
        ready = await this.probeReady();
      } catch {
        // Socket refused/timed out → editor isn't running (or the listener
        // hasn't bound yet). Surface the clean "unavailable" fast; do NOT
        // dispatch the real command.
        this.editorReady = false;
        return "engine_unavailable";
      }
      if (ready) {
        this.editorReady = true;
        return "ready";
      }
      if (Date.now() >= deadline) return "timeout";
      await sleep(Math.min(delay, Math.max(0, deadline - Date.now())));
      delay = Math.min(delay * 1.5, READINESS_POLL_MAX_MS);
    }
  }

  /** One `mcp_status` round-trip. Rejects on connection failure. */
  private async probeReady(): Promise<boolean> {
    const resp = await this.sendCommandOnce("mcp_status", {});
    const result = isRecord(resp) ? resp.result : undefined;
    return isRecord(result) && result.ready === true;
  }
}

// ── helpers ──────────────────────────────────────────────────────────

function backoff(attempt: number): number {
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
}

/** The error for a command that cannot be put on the wire at all. */
function unsendable(command: string, err: FrameError): Envelope {
  return envelopeError(`Command '${command}' was NOT sent: ${err.message}.`, {
    code: ErrorCode.INVALID_ARGUMENT,
    hint: "Put large data in a file and pass its path (editor_python_run takes `file`).",
  });
}

/** Coerce a parsed bridge reply into our Envelope shape (defensive). */
function normalizeEnvelope(parsed: unknown): Envelope {
  if (isRecord(parsed) && (parsed.status === "success" || parsed.status === "error")) {
    return parsed as unknown as Envelope;
  }
  // A handler that returned a bare object without the wrapper — treat as success
  // payload to stay tolerant, matching the Python pass-through behaviour.
  return { status: "success", result: parsed };
}

/** Process-wide singleton, lazily created (mirrors `get_unreal_connection`). */
let singleton: UnrealConnection | undefined;
export function getConnection(): UnrealConnection {
  return (singleton ??= new UnrealConnection());
}
