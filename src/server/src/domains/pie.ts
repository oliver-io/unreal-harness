/**
 * Domain: pie — Play-In-Editor lifecycle, live-world queries, synthetic input.
 *
 * These tools drive PIE (start/stop),
 * read the live PIE world (which the editor-world actor tools never see), and
 * inject synthetic keyboard/mouse input. None are blocked during PIE — they are
 * the automation surface for a running session — and none support dry_run.
 */

import { z } from "zod";
import type { ToolDef, ToolContext } from "../registry/types.ts";
import {
  bridgeTool,
  defineTool,
  pluginTooOld,
  pluginProtocolLevel,
  PLUGIN_PROTOCOL,
} from "./_shared.ts";
import { config } from "../config.ts";
import { type Envelope, envelopeError, isRecord } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";
import {
  acquire,
  release,
  forceRelease,
  markStarted,
  snapshot,
  type AcquireResult,
  type EvictReason,
  type PublicHolder,
} from "../pie/lease.ts";
import { ANONYMOUS_SESSION } from "../session/liveness.ts";
import type { UnrealConnection } from "../bridge/connection.ts";
import { analyzeVideoFile } from "./video.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── PIE lease coordination ────────────────────────────────────────────────
//
// One editor → one PIE world → one agent at a time. `pie_start`/`pie_stop` are
// wrapped by an in-process lease (src/pie/lease.ts) so concurrent agents take
// turns instead of stomping each other. The lease IDs agents by MCP sessionId;
// it is reset whenever the server restarts.
//
// `error_code`s below are SERVER-side coordination signals (not the C++ closed
// taxonomy): an agent that only checks envelope `status` correctly treats
// "wait"/"evicted" as a non-start; one that reads `result.pie_lease.state` gets
// the precise outcome.
const PIE_BUSY = "pie_busy"; // someone else holds the lease — wait & re-call
const PIE_LEASE_LOST = "pie_lease_lost"; // you lost the lease AND another session took it (or forced it)
const PIE_NOT_HOLDER = "pie_not_holder"; // you never held the lease
const PIE_TAKEOVER_FAILED = "pie_takeover_failed"; // couldn't clear a stale PIE

/** The `result.pie_lease` block surfaced to agents on every lease decision. */
function leaseBlock(
  state: string,
  data: { acq?: AcquireResult; message: string; holder?: PublicHolder | null },
): Record<string, unknown> {
  const holder = data.acq ? data.acq.holder : (data.holder ?? null);
  return {
    state,
    message: data.message,
    you_hold: state === "started" || state === "already_holding",
    position: data.acq?.position ?? null,
    queue_length: data.acq?.queue_length ?? snapshot().queue_length,
    // The longest a holder may stay SILENT (no request at all) before the lease
    // lapses — not a limit on how long PIE may be held. holder.idle_limit_ms is the
    // limit that applies to the current holder.
    lease_ttl_seconds: Math.round(config.pieLeaseTtlMs / 1000),
    holder,
  };
}

/** Add a `pie_lease` block to a (bridge or synthetic) envelope's result. */
function withLease(env: Envelope, block: Record<string, unknown>): Envelope {
  const base = isRecord(env.result) ? env.result : {};
  return { ...env, result: { ...base, pie_lease: block } };
}

async function editorPieRunning(conn: UnrealConnection): Promise<boolean> {
  const env = await conn.sendCommand("pie_get_state", {});
  return isRecord(env.result) && env.result.is_running === true;
}

/**
 * Reconcile the editor before a freshly-promoted agent starts: if a PIE is still
 * live (a crashed/evicted prior holder, or one started outside the lease), STOP
 * it and wait until it has fully ended — we must never inherit a session already
 * in use — then start a clean PIE. Returns the bridge `pie_start` envelope, or an
 * error envelope if the stale session could not be cleared.
 */
async function takeoverAndStart(
  conn: UnrealConnection,
  mapPath: string,
  inViewport: boolean,
  failOnBlueprintErrors: boolean,
  signal: AbortSignal | undefined,
  netMode: PieNetModeArgs = {},
  windowSize?: { width: number; height: number },
): Promise<Envelope> {
  if (await editorPieRunning(conn)) {
    await conn.sendCommand("pie_stop", {}); // best-effort; async end
    const deadline = Date.now() + config.pieTakeoverTimeoutMs;
    while (await editorPieRunning(conn)) {
      if (signal?.aborted) {
        return { status: "error", error: "pie_start aborted during takeover." };
      }
      if (Date.now() >= deadline) {
        return {
          status: "error",
          error_code: PIE_TAKEOVER_FAILED,
          error:
            `A previous PIE session did not stop within ` +
            `${Math.round(config.pieTakeoverTimeoutMs / 1000)}s; cannot start a ` +
            `clean session. The editor may need manual attention.`,
        };
      }
      await sleep(500);
    }
  }
  const params: Record<string, unknown> = {};
  if (mapPath) params.map_path = mapPath;
  if (inViewport) params.in_viewport = true;
  if (failOnBlueprintErrors) params.fail_on_blueprint_errors = true;
  // Net mode (GAP-119): forwarded only when given — omitted keeps the editor's Play settings.
  if (netMode.net_mode !== undefined) params.net_mode = netMode.net_mode;
  if (netMode.num_clients !== undefined) params.num_clients = netMode.num_clients;
  if (netMode.single_process !== undefined) params.single_process = netMode.single_process;
  // Window size (GAP-131): forwarded only when given — omitted keeps the Play settings' size.
  if (windowSize) {
    params.window_width = windowSize.width;
    params.window_height = windowSize.height;
  }
  return conn.sendCommand("pie_start", params);
}

/** pie_start's optional per-session net mode (GAP-119); every field absent = the editor's Play settings. */
interface PieNetModeArgs {
  net_mode?: "standalone" | "listen" | "client";
  num_clients?: number;
  single_process?: boolean;
}

function sessionOf(ctx: ToolContext): string {
  return ctx.sessionId ?? ANONYMOUS_SESSION;
}

/** Map pie_stop args → bridge params (omit empty session_id, matching Python). */
function forwardStopParams(args: { session_id: string }): Record<string, unknown> {
  return args.session_id ? { session_id: args.session_id } : {};
}

/** What the editor reports about PIE + the map loaded in the editor. */
async function editorPieState(conn: UnrealConnection): Promise<Record<string, unknown>> {
  const env = await conn.sendCommand("pie_get_state", {});
  return isRecord(env.result) ? env.result : {};
}

/**
 * After a stop was requested: wait for PIE to end, then put the editor back on the
 * map it had before `pie_start` loaded another one. A server-layer composite over
 * `pie_stop`'s own result + `pie_get_state` + `level_load`.
 *
 * The map to go back to comes ONLY from the stop result of the session just
 * stopped: the plugin writes a fresh record at every `pie_start`, tags it with
 * that session, hands it over in `pie_stop` (`editor_map_record: "current"`) and
 * clears it. A record from any other session is never used — the alternative was
 * a process-wide value that survived across sessions and would load the WRONG
 * map. Returns the `editor_map_restore` block; every skip says why.
 */
async function restoreEditorMap(
  conn: UnrealConnection,
  signal: AbortSignal | undefined,
  stopResult: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const record = stopResult.editor_map_record;
  if (typeof record !== "string") {
    const level = await pluginProtocolLevel(conn);
    return {
      restored: false,
      reason:
        `The loaded editor plugin (protocol ${level ?? "unknown"}) does not report which PIE session ` +
        `its recorded editor map belongs to (needs protocol ${PLUGIN_PROTOCOL.pieMapRecord}), so the ` +
        "recorded map may be left over from an earlier session. Not restoring — load the map you " +
        "want with level_load (pie_start reported it as editor_map_before).",
    };
  }
  if (record !== "current") {
    return {
      restored: false,
      reason:
        record === "other_session"
          ? "The recorded editor map belongs to a different PIE session than the one just stopped " +
            "(this session was not started by that pie_start). Not restoring; the record was discarded."
          : "No editor map is recorded for the PIE session just stopped (it was not started by " +
            "pie_start). Nothing to restore.",
    };
  }
  const target =
    typeof stopResult.editor_map_before_pie_start === "string"
      ? stopResult.editor_map_before_pie_start
      : "";
  const played = typeof stopResult.editor_map_played === "string" ? stopResult.editor_map_played : "";
  if (!target || target === played) {
    return {
      restored: false,
      editor_map: played,
      reason: target
        ? "pie_start did not load a different map for this session; the editor is already on the map it had."
        : "No editor map was loaded when this session's pie_start was called.",
    };
  }

  const deadline = Date.now() + config.pieTakeoverTimeoutMs;
  let state = await editorPieState(conn);
  while (state.is_running === true) {
    if (signal?.aborted) return { restored: false, reason: "request aborted before PIE ended" };
    if (Date.now() >= deadline) {
      return {
        restored: false,
        reason:
          `PIE did not end within ${Math.round(config.pieTakeoverTimeoutMs / 1000)}s; the ` +
          "editor map was left as is. Load it yourself with level_load.",
      };
    }
    await sleep(250);
    state = await editorPieState(conn);
  }
  const current = typeof state.editor_map === "string" ? state.editor_map : "";
  if (target === current) return { restored: false, editor_map: current, reason: "already on that map" };
  if (played && current && current !== played) {
    // Someone loaded another map since this session's pie_start — theirs stands.
    return {
      restored: false,
      editor_map: current,
      restore_to: target,
      reason:
        `The editor is no longer on the map this session played (${played}); it is on ${current}. ` +
        "Not replacing a map this session did not load.",
    };
  }
  if (state.editor_map_dirty === true) {
    return {
      restored: false,
      editor_map: current,
      restore_to: target,
      reason:
        "The map currently loaded in the editor has unsaved changes; loading another map " +
        "would discard them. Save it (level_save) or load the map yourself (level_load).",
    };
  }
  const load = await conn.sendCommand("level_load", { package_path: target });
  if (load.status !== "success") {
    return { restored: false, editor_map: current, restore_to: target, reason: load.error ?? "level_load failed" };
  }
  return { restored: true, editor_map: target, previous_editor_map: current };
}

const pieStart = defineTool({
  name: "pie_start",
  domain: "pie",
  description:
    "Acquire the shared PIE lease and start a Play-In-Editor session. Only ONE " +
    "agent may run PIE at a time; this serializes access across agents. If the " +
    "lease is free you get it and PIE starts (returns immediately — poll " +
    "pie_get_state for readiness). If another agent holds it you get a 'wait' " +
    "response (status:error, error_code:pie_busy) with your queue position — " +
    "CALL pie_start AGAIN to keep your place (FIFO); you are promoted when the " +
    "holder calls pie_stop or goes silent. The lease has NO time limit while its " +
    "holder is active: every tool call the holder makes keeps it, and it lapses " +
    "only after the holder has made no request at all for a while (10 min with its " +
    "event stream open, 5 min without one, ~45 s after its client died). On a stale/crashed " +
    "prior session the lease stops it before starting yours. map_path optionally " +
    "loads a map first — and that map STAYS loaded in the editor after PIE ends, so " +
    "a later pie_start without map_path plays it: the result reports " +
    "editor_map_before (what was loaded), editor_map (what PIE will play) and " +
    "map_loaded; pie_stop restore_editor_map:true puts the earlier map back, and " +
    "pie_get_state / mcp_status report editor_map so you can assert it. " +
    "Blueprints with compile errors do NOT open the engine's blocking 'Blueprint " +
    "Compilation Errors' dialog: PIE proceeds (the engine's unattended behaviour) and " +
    "the result lists them in blueprint_errors[] with a warning — pass " +
    "fail_on_blueprint_errors:true to refuse the start instead (asset_compile_failed). " +
    "Plugin protocol 6+: a session started here runs UNTHROTTLED while the editor is in the " +
    "background or minimized, and the result reports unattended and pie_window — " +
    "'harness_non_activating' when unattended mode is on (editor_set_unattended): the PIE window " +
    "is created shown without activation, unfocused, at the bottom of the z-order; " +
    "'engine_default' (the engine's own window, which activates), " +
    "'engine_default_multi_client' (unattended, but several PIE clients need the engine's " +
    "windows) or 'level_viewport' (in_viewport). " +
    "NET MODE (plugin protocol 9): net_mode 'standalone' | 'listen' (the first PIE instance is a " +
    "listen server with a local player, further clients connect to it) | 'client' (every instance " +
    "is a client of a dedicated server), num_clients (1-64) and single_process override the editor's " +
    "Play settings for THIS session only (the settings themselves are never written); all omitted = " +
    "the Play settings, exactly as before. The result reports net_mode, num_clients, single_process, " +
    "net_mode_source ('request' | 'editor_settings') and launches_separate_process. single_process " +
    "false with more than one client or net_mode 'client' starts separate processes, which makes the " +
    "engine save every dirty package first behind a blocking prompt — such an override is refused " +
    "(asset_dirty, dirty_packages[]) while anything is unsaved; pass single_process:true instead. " +
    "With several PIE worlds most tools act on the FIRST one (under 'client' + single_process that is " +
    "the windowless dedicated server) — pie_get_state lists worlds[] and world_targeting; there is no " +
    "general world selector yet (docs/BUGS.md GAP-120) — only pie_send_mouse / pie_send_keystrokes " +
    "take pie_instance (plugin protocol 17). " +
    "WINDOW SIZE (plugin protocol 11): window_width + window_height (pixels, 64-8192, both or " +
    "neither) open THIS session's PIE window at that client-area size — e.g. a narrow window to " +
    "check UI wrapping; refused with in_viewport (the level viewport has no window to size). The " +
    "Play settings are not changed: the size is set on the session's copy, and the window size and " +
    "position the engine itself saves when PIE ends are put back after the session, so a later " +
    "pie_start without them opens exactly as before. Only the first PIE window is sized (further " +
    "clients keep the Play settings' client-window size). The result reports window_size " +
    "{width,height} and window_size_source ('request' | 'editor_settings' | 'level_viewport'); " +
    "assert the real size with pie_get_state pie_window.client_size (= the requested client area) " +
    "and pie_window.viewport_size (the rendered pixels — the engine lays its title bar out at the " +
    "measured height, not the 34 px it assumes when sizing, so the viewport can be a few pixels " +
    "taller than requested; 2 px measured in UE 5.7) (docs/BUGS.md GAP-131).",
  input: z.object({
    map_path: z
      .string()
      .default("")
      .describe(
        'Optional map asset path to load before starting PIE (e.g. "/Game/Maps/TestMap"). ' +
          "The map remains the editor's loaded map afterwards (see pie_stop restore_editor_map).",
      ),
    fail_on_blueprint_errors: z
      .boolean()
      .default(false)
      .describe(
        "Refuse to start (asset_compile_failed, nothing started, lease released) when a loaded " +
          "Blueprint is in the compile-error state. Default false: start anyway and list them in " +
          "result.blueprint_errors[].",
      ),
    requester: z
      .string()
      .default("")
      .describe(
        "Optional human-readable label for the queue (e.g. a task name) — purely " +
          "diagnostic, shown to other agents in the lease/queue readout.",
      ),
    in_viewport: z
      .union([z.boolean(), z.string()]) // string-coerce: stale client schemas send "true"
      .default(false)
      .transform((v) => v === true || v === "true" || v === "1")
      .describe(
        "Run PIE inside the level-editor viewport instead of the Play-settings " +
          "window. Use when the editor viewport is being Pixel-Streamed (a remote " +
          "viewer can only see in-viewport PIE).",
      ),
    net_mode: z
      .enum(["standalone", "listen", "client"])
      .optional()
      .describe(
        "Net mode for THIS session (plugin protocol 9): 'standalone' (no networking), 'listen' " +
          "(the first PIE instance hosts as a listen server; further clients connect to it) or " +
          "'client' (all instances are clients of a dedicated server — in-process and windowless " +
          "with single_process, else a separate process). Omit to use the editor's Play settings.",
      ),
    num_clients: z
      .number()
      .int()
      .min(1)
      .max(64)
      .optional()
      .describe(
        "Number of PIE client instances (1-64) for THIS session; a dedicated server is not counted. " +
          "Omit to use the editor's Play settings.",
      ),
    single_process: z
      .boolean()
      .optional()
      .describe(
        "true: every instance (and the dedicated server) runs inside the editor process — no save " +
          "prompt, every world visible to the harness. false: extra clients and the dedicated server " +
          "are separate processes (refused while packages are unsaved). Omit to use the editor's Play settings.",
      ),
    window_width: z
      .number()
      .int()
      .min(64)
      .max(8192)
      .optional()
      .describe(
        "PIE window client-area width in pixels (64-8192) for THIS session (plugin protocol 11); pass " +
          "with window_height. Not with in_viewport. Omit to use the Play settings' new-window size.",
      ),
    window_height: z
      .number()
      .int()
      .min(64)
      .max(8192)
      .optional()
      .describe(
        "PIE window client-area height in pixels (64-8192); pass with window_width. Omit to use the " +
          "Play settings' new-window size.",
      ),
  }),
  handler: async (args, ctx: ToolContext) => {
    if ((args.window_width === undefined) !== (args.window_height === undefined)) {
      return envelopeError("pie_start: window_width and window_height go together", {
        code: ErrorCode.INVALID_ARGUMENT,
        hint: "Pass both (the PIE window's client-area size in pixels), or neither to use the Play settings' size. Nothing was started.",
      });
    }
    const windowSize =
      args.window_width !== undefined && args.window_height !== undefined
        ? { width: args.window_width, height: args.window_height }
        : undefined;
    if (windowSize && args.in_viewport) {
      return envelopeError("pie_start: window_width/window_height cannot be combined with in_viewport", {
        code: ErrorCode.INVALID_ARGUMENT,
        hint:
          "In-viewport PIE plays inside the level-editor viewport, which has no window of its own to size. " +
          "Drop in_viewport to play in a new window of that size, or drop the size. Nothing was started.",
      });
    }
    if (windowSize) {
      // An older plugin ignores these and silently opens the Play settings' window size.
      const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.pieWindowSize, "pie_start window_width/window_height");
      if (tooOld) return tooOld;
    }
    const netMode: PieNetModeArgs = {};
    if (args.net_mode !== undefined) netMode.net_mode = args.net_mode;
    if (args.num_clients !== undefined) netMode.num_clients = args.num_clients;
    if (args.single_process !== undefined) netMode.single_process = args.single_process;
    if (Object.keys(netMode).length > 0) {
      // An older plugin ignores these and silently plays the Play settings' net mode.
      const tooOld = await pluginTooOld(
        ctx.conn,
        PLUGIN_PROTOCOL.pieNetMode,
        "pie_start net_mode/num_clients/single_process",
      );
      if (tooOld) return tooOld;
    }
    if (args.fail_on_blueprint_errors) {
      // An older plugin ignores the flag and would start PIE (and open the dialog).
      const tooOld = await pluginTooOld(
        ctx.conn,
        PLUGIN_PROTOCOL.pieBlueprintErrors,
        "pie_start fail_on_blueprint_errors",
      );
      if (tooOld) return tooOld;
    }
    const sessionId = sessionOf(ctx);
    const label = args.requester.trim() || `session ${sessionId.slice(0, 8)}`;
    const acq = await acquire(sessionId, label, ctx.signal, config.pieAcquireCapMs);

    if (acq.outcome === "aborted") {
      return withLease(
        { status: "error", error: "pie_start aborted (client disconnected or cancelled)." },
        leaseBlock("aborted", { acq, message: "Request aborted; queue slot released." }),
      );
    }

    if (acq.outcome === "waiting") {
      const who = acq.holder?.label ?? "another agent";
      const waitS = acq.holder ? Math.max(0, Math.round(acq.holder.expires_in_ms / 1000)) : 0;
      return withLease(
        {
          status: "error",
          error_code: PIE_BUSY,
          error:
            `PIE is in use by ${who}. You are queued at position ${acq.position}. ` +
            `This is NOT a failure to abort on — call pie_start again to hold your ` +
            `place. You will be promoted when the holder stops, or — only if it makes ` +
            `no further request — when its lease lapses in ~${waitS}s.`,
        },
        leaseBlock("waiting", {
          acq,
          message: "Re-call pie_start to keep your place in line (FIFO).",
        }),
      );
    }

    if (acq.outcome === "already_held") {
      return withLease(
        { status: "success", result: {} },
        leaseBlock("already_holding", {
          acq,
          message:
            "You already hold the PIE lease; not restarting. Poll pie_get_state " +
            "for readiness, or pie_stop to release it for the next agent.",
        }),
      );
    }

    // Fresh acquire → reconcile the editor and start a clean PIE.
    const startEnv = await takeoverAndStart(
      ctx.conn,
      args.map_path,
      args.in_viewport,
      args.fail_on_blueprint_errors,
      ctx.signal,
      netMode,
      windowSize,
    );
    if (startEnv.status === "error") {
      // Don't hold a lease we couldn't use — release so the next agent proceeds.
      release(sessionId);
      return withLease(
        startEnv,
        leaseBlock("start_failed", {
          message:
            "Could not start PIE; the lease was released. Inspect the error and retry pie_start.",
        }),
      );
    }
    // PIE is now starting for this holder — arm the keep-alive's liveness clock.
    // The editor's id for this PIE session pins a late stop to the session this
    // holder started (see pie_stop's `reclaimed` path).
    const pieSessionId =
      isRecord(startEnv.result) && typeof startEnv.result.session_id === "string"
        ? startEnv.result.session_id
        : undefined;
    markStarted(sessionId, pieSessionId);
    return withLease(
      startEnv,
      leaseBlock("started", {
        acq,
        message:
          "PIE lease acquired and session starting. Poll pie_get_state for readiness; " +
          "call pie_stop when done to free the lease for the next agent.",
      }),
    );
  },
});

const pieStop = defineTool({
  name: "pie_stop",
  domain: "pie",
  description:
    "Release the shared PIE lease and stop your Play-In-Editor session, promoting " +
    "the next agent in line. Only the lease holder may stop PIE: if you lost the " +
    "lease and ANOTHER session took it (or force-released it) you get " +
    "error_code:pie_lease_lost and the current session is left untouched; if " +
    "another session holds it and you never did, pie_not_holder (naming the holder " +
    "and how long it has been silent — pie_lease_release force:true is the override " +
    "for a dead holder). If your lease merely lapsed because your session was silent " +
    "and nobody took it since, the stop is still honoured (pie_lease.state " +
    "'released', lease_lapsed:<reason>) and is pinned to the PIE session you " +
    "started. session_id (from pie_start) is validated against the active session " +
    "when provided. " +
    "restore_editor_map:true additionally waits for PIE to end and reloads the map " +
    "the editor had before THIS session's pie_start loaded another one " +
    "(result.editor_map_restore {restored, editor_map, reason?}). The map comes only " +
    "from the record of the session being stopped (result.editor_map_record " +
    "'current' | 'other_session' | 'none', written afresh by every pie_start and " +
    "cleared here) — a session not started by pie_start, or an older plugin, is " +
    "skipped with the reason; it never discards unsaved changes and never replaces a " +
    "map someone loaded since. To free a " +
    "lease a dead agent left behind, use pie_lease_release.",
  input: z.object({
    session_id: z
      .string()
      .default("")
      .describe(
        "Optional engine session ID from pie_start; if provided, validates it " +
          "matches the active session before stopping.",
      ),
    restore_editor_map: z
      .boolean()
      .default(false)
      .describe(
        "After PIE has ended, reload the editor map that was loaded before pie_start's map_path " +
          "replaced it. Default false (the PIE map stays loaded). Skipped — and reported — when the " +
          "session being stopped has no record of its own, the current map has unsaved changes, or " +
          "the editor is no longer on the map this session played.",
      ),
  }),
  annotations: { idempotentHint: true },
  handler: async (args, ctx: ToolContext) => {
    const sessionId = sessionOf(ctx);
    const rel = release(sessionId);
    // Applied to a stop this call actually forwarded and that succeeded.
    const withRestore = async (env: Envelope): Promise<Envelope> => {
      if (!args.restore_editor_map) return env;
      const base = isRecord(env.result) ? env.result : {};
      if (env.status !== "success") {
        // No session was stopped by this call (not in PIE, session-id mismatch, …):
        // there is no record that belongs to "the session just stopped".
        return {
          ...env,
          result: {
            ...base,
            editor_map_restore: {
              restored: false,
              reason: "pie_stop did not stop a PIE session, so no editor map was restored.",
            },
          },
        };
      }
      return {
        ...env,
        result: {
          ...base,
          editor_map_restore: await restoreEditorMap(ctx.conn, ctx.signal, base),
        },
      };
    };

    if (rel.outcome === "reclaimed") {
      // The caller's lease lapsed through silence but nobody has taken the lease
      // since: whatever PIE the editor is
      // running is still the one this caller started. Honour the stop, pinned to
      // that session's id so it can never stop a session started by someone else.
      const params = forwardStopParams(args);
      if (!args.session_id && rel.pieSessionId) params.session_id = rel.pieSessionId;
      const lateEnv = await withRestore(await ctx.conn.sendCommand("pie_stop", params));
      const reason = rel.reason ?? "expired";
      return withLease(lateEnv, {
        ...leaseBlock("released", {
          message:
            `Your lease had lapsed (${reason}) but no other agent had taken it, so the ` +
            "stop was forwarded for the PIE session you started. The lease is free.",
        }),
        lease_lapsed: reason,
      });
    }

    if (rel.outcome === "evicted") {
      const why: Record<EvictReason, string> = {
        expired: `lapsed (your session made no request for ${Math.round(config.pieLeaseTtlMs / 60000)} minutes)`,
        pie_ended: "was released because its PIE session stopped or crashed",
        pie_failed_start: "was released because PIE never started",
        editor_down: "was released because the editor became unreachable",
        session_gone:
          "was reclaimed because your MCP session's event stream closed and nothing was heard from it",
        session_idle: "was reclaimed because your MCP session made no request for too long",
        force_released: "was taken away by another agent with pie_lease_release force:true",
      };
      const reason = rel.reason ?? "expired";
      return withLease(
        {
          status: "error",
          error_code: PIE_LEASE_LOST,
          error:
            `Your PIE lease ${why[reason]}, and ${
              rel.holder ? `${rel.holder.label} has taken it since` : "it was taken from you"
            }; you no longer hold it. The current ` +
            "editor state is not yours to stop — NOT forwarding pie_stop. Re-queue " +
            "with pie_start if you still need PIE.",
        },
        leaseBlock("lease_lost", {
          holder: rel.holder,
          message: `Lease lost (${reason}); ${
            rel.holder ? "another agent now holds it" : "the lease is now free"
          }.`,
        }),
      );
    }

    if (rel.outcome === "not_holder") {
      // Another agent holds the lease → refuse: never stop their live session.
      if (rel.holder) {
        return withLease(
          {
            status: "error",
            error_code: PIE_NOT_HOLDER,
            error:
              `You do not hold the PIE lease — it is held by ${rel.holder.label} ` +
              `(session ${rel.holder.session_id}, last heard from ` +
              `${Math.round(rel.holder.idle_ms / 1000)}s ago, session ${rel.holder.session_state}; ` +
              `it lapses after ${Math.round(rel.holder.idle_limit_ms / 1000)}s of silence). ` +
              "Not stopping their session. Use pie_start to queue for your own. The lease " +
              "belongs to the MCP session that called pie_start: a different client process " +
              "is a different session. If that holder is dead or was an earlier process of " +
              "yours, pie_lease_release force:true takes the lease and stops its PIE.",
          },
          leaseBlock("not_holder", {
            holder: rel.holder,
            message: "Acquire the lease with pie_start before stopping PIE.",
          }),
        );
      }
      // Lease is FREE: forward to the bridge so an untracked/orphaned PIE (e.g.
      // one left running across a server restart, which wipes the lease) can
      // still be cleaned up. The bridge returns not_in_pie if nothing is running.
      const orphanEnv = await withRestore(
        await ctx.conn.sendCommand("pie_stop", forwardStopParams(args)),
      );
      return withLease(
        orphanEnv,
        leaseBlock("not_holder", {
          message:
            "Lease was free; forwarded the stop to the editor to clear any " +
            "untracked PIE session.",
        }),
      );
    }

    // Holder → forward the stop to the bridge.
    const stopEnv = await withRestore(
      await ctx.conn.sendCommand("pie_stop", forwardStopParams(args)),
    );
    return withLease(
      stopEnv,
      leaseBlock("released", {
        message: "PIE lease released; the next queued agent (if any) may now start.",
      }),
    );
  },
});

// The explicit lease override. pie_stop is deliberately strict (only the holder
// may stop PIE); this is the documented way to clear a lease whose holder is dead
// or stuck, and it always says who held it.
const pieLeaseRelease = defineTool({
  name: "pie_lease_release",
  domain: "pie",
  description:
    "Release the shared PIE lease and report who held it (result.previous_holder: " +
    "session_id, label, held_ms, idle_ms, session_state 'connected'|'idle'|'gone'). " +
    "Without force it releases only YOUR lease; if another session holds it you get " +
    "error_code:pie_not_holder with that holder's details so you can judge whether " +
    "it is dead. force:true takes the lease from whoever holds it — use it only for " +
    "a holder that is gone or stuck (a live holder's next pie_stop is told " +
    "pie_lease_lost and will not touch the next session). stop_pie (default true) " +
    "also stops the PIE session that lease was running. Normally unnecessary: a " +
    "holder whose MCP session dies is reclaimed automatically (its event stream " +
    "closing + ~45s of silence, or 5 min without any request when it has no event " +
    "stream), as is a queued session that stops re-calling pie_start (2 min). " +
    "Read-only inspection of the lease is pie_get_state.",
  input: z.object({
    force: z
      .boolean()
      .default(false)
      .describe("Take the lease even though another session holds it. Default false."),
    stop_pie: z
      .boolean()
      .default(true)
      .describe("Also stop the PIE session the released lease was running. Default true."),
  }),
  annotations: { idempotentHint: true },
  handler: async (args, ctx: ToolContext) => {
    const sessionId = sessionOf(ctx);
    const snap = snapshot(sessionId);

    if (!snap.holder) {
      return withLease(
        { status: "success", result: { released: false, previous_holder: null } },
        leaseBlock("free", { message: "The PIE lease was not held by anyone." }),
      );
    }

    if (!snap.you_hold && !args.force) {
      return withLease(
        {
          status: "error",
          error_code: PIE_NOT_HOLDER,
          error:
            `The PIE lease is held by ${snap.holder.label} (session ${snap.holder.session_id}, ` +
            `held ${Math.round(snap.holder.held_ms / 1000)}s, last heard from ` +
            `${Math.round(snap.holder.idle_ms / 1000)}s ago, session ${snap.holder.session_state}). ` +
            "Nothing was released. If that holder is dead or stuck, call pie_lease_release " +
            "with force:true.",
          result: { released: false, previous_holder: snap.holder },
        },
        leaseBlock("not_holder", {
          holder: snap.holder,
          message: "Pass force:true to take the lease from another session.",
        }),
      );
    }

    const forced = forceRelease(sessionId);
    const result: Record<string, unknown> = {
      released: forced.released,
      forced: !snap.you_hold,
      previous_holder: forced.previous,
    };
    if (args.stop_pie) {
      // Best-effort: not_in_pie simply means there was nothing left to stop.
      const stop = await ctx.conn.sendCommand("pie_stop", {});
      result.pie_stop =
        stop.status === "success"
          ? { stopped: true }
          : { stopped: false, error_code: stop.error_code ?? null, error: stop.error ?? null };
    }
    return withLease(
      { status: "success", result },
      leaseBlock("released", {
        message: "PIE lease released; the next queued agent (if any) may now start.",
      }),
    );
  },
});

const pieGetState = defineTool({
  name: "pie_get_state",
  domain: "pie",
  description:
    "Check if a Play-In-Editor session is running and get world info, PLUS the " +
    "shared lease state: who holds PIE (with idle_ms / session_state), the FIFO wait " +
    "queue, and whether YOU hold it (result.pie_lease). Also reports the map loaded " +
    "in the EDITOR: editor_map (package path), editor_map_dirty, and — only while " +
    "the PIE session that is RUNNING was started by a pie_start that replaced the " +
    "editor's map — editor_map_before_pie_start (it is never reported once PIE has " +
    "stopped, and never carried over from an earlier session), so you can assert " +
    "which map a pie_start without map_path would play. Plugin protocol 6+: unattended " +
    "{enabled, source, throttle{throttled, harness_override_active, override_reason, " +
    "engine_would_throttle, setting_throttle_cpu_when_not_foreground, app_foreground, " +
    "app_has_focus, all_windows_minimized}, frame_rate{fps, avg_frame_ms, max_frame_ms, frames, " +
    "window_seconds, pie_active, sampled_ms_ago}} and pie_window {exists, created_by_harness, " +
    "minimized, cloaked (another virtual desktop), foreground, client_size{x,y}, viewport_size{x,y}, " +
    "os_client_size{x,y}}: client_size = the window's Slate client area (the Play settings' / " +
    "pie_start's window size; UE draws its own border and title bar), viewport_size = the game " +
    "viewport's rendered pixels, os_client_size = the OS client rect = the whole window. Binaries " +
    "without os_client_size reported the OS client rect under client_size (GAP-131). Plugin protocol 9, " +
    "while PIE runs: net_mode {net_mode, num_clients, single_process, launch_separate_server_setting, " +
    "server_in_separate_process, pie_instances, client_instances_created} of the running session, " +
    "worlds[] {pie_instance, world_name, net_mode (standalone|dedicated_server|listen_server|client), " +
    "has_authority, has_viewport, local_players, first} and — with more than one PIE world — " +
    "world_targeting {first_pie_world, note}: which world each tool acts on (no general selector yet, " +
    "GAP-120; pie_send_mouse / pie_send_keystrokes take worlds[].pie_instance as pie_instance). " +
    "Read-only — does not affect the lease.",
  input: z.object({
    random_string: z
      .string()
      .default("")
      .describe("Unused placeholder (no-arg tool)."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: async (_args, ctx: ToolContext) => {
    const env = await ctx.conn.sendCommand("pie_get_state", {});
    return withLease(env, { ...snapshot(sessionOf(ctx)) });
  },
});

const pieQuery = bridgeTool({
  name: "pie_query",
  domain: "pie",
  description:
    "Query the LIVE Play-In-Editor world state — fills the gap left by the " +
    "editor-world actor tools (which never see PIE-spawned actors). Requires PIE " +
    "running. query: 'summary' (default), 'players'/'player'/'pawn' (piloted pawn " +
    "name + camera POV), 'actors' (filtered, capped by limit), or 'all'.",
  input: z.object({
    query: z
      .string()
      .default("summary")
      .describe(
        "What to return: 'summary' (world/map, totals, possessed_pawns), " +
          "'players'/'player'/'pawn' (per-controller pawn + velocity/view_target/camera_pov), " +
          "'actors' (substring-filtered PIE-world actor list, capped by limit), or 'all'.",
      ),
    filter: z
      .string()
      .default("")
      .describe(
        "Substring filter for query='actors' (matches name/label/class).",
      ),
    limit: z
      .number()
      .int()
      .default(200)
      .describe("Max actors returned for query='actors' (default 200)."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  // Always send query + limit; omit filter when empty (matches Python).
  params: (a) => {
    const p: Record<string, unknown> = { query: a.query, limit: a.limit };
    if (a.filter) p.filter = a.filter;
    return p;
  },
});

/** {"shift","ctrl","alt","cmd"} — keystroke modifier chord. */
const KeyModifiers = z.object({
  shift: z.boolean().optional(),
  ctrl: z.boolean().optional(),
  alt: z.boolean().optional(),
  cmd: z.boolean().optional(),
});

/**
 * A PIE instance index (FWorldContext::PIEInstance — pie_get_state worlds[].pie_instance) for the
 * input tools (plugin protocol 17, GAP-120 partial). Omitted = the first PIE world with a viewport.
 */
const PieInstance = z.number().int().min(0).max(2147483647).optional();

const Keystroke = z.object({
  key: z
    .string()
    .describe('UE key name (e.g. "I", "W", "SpaceBar", "Escape", "LeftShift").'),
  event_type: z.enum(["pressed", "released"]).describe('"pressed" or "released".'),
  delay_ms: z
    .number()
    .int()
    .optional()
    .describe("Milliseconds to wait BEFORE this event (default 0)."),
  modifiers: KeyModifiers.optional().describe(
    '{"shift","ctrl","alt","cmd"} booleans.',
  ),
});

const pieSendKeystrokesInput = z.object({
  actions: z
    .array(Keystroke)
    .describe(
      "Array of keystroke events executed in order. Each: key (required), " +
        "event_type ('pressed'|'released', required), delay_ms (optional, waits " +
        "before the event), modifiers (optional shift/ctrl/alt/cmd).",
    ),
  injection: z
    .enum(["slate", "player_controller"])
    .optional()
    .default("slate")
    .describe(
      "Where each event enters the engine during PIE. 'slate' (default): at the Slate " +
        "application, exactly where a hardware key enters — Slate input preprocessors " +
        "(IInputProcessor chains, e.g. a global Escape handler) see it first, then the " +
        "focused widget (in-game UI included), then the game viewport → PlayerController → " +
        "Enhanced Input. 'player_controller': handed straight to APlayerController::InputKey, " +
        "bypassing Slate entirely (no preprocessor, no widget, no viewport sees it) — needs no " +
        "focus and never moves it; use it for pure gameplay input when you must not disturb " +
        "editor focus. Outside PIE events always go through Slate to the editor's focused widget.",
    ),
  focus_viewport: z
    .boolean()
    .optional()
    .describe(
      "Keyboard-focus policy. With injection 'slate': omitted (default) = focus the PIE game " +
        "viewport only when keyboard focus is currently OUTSIDE the game, so the key cannot land " +
        "in an editor panel while an in-game menu that holds focus keeps it; true = always focus " +
        "the viewport widget itself (takes focus away from in-game UI); false = never change focus " +
        "(the key goes to preprocessors and whatever is focused — possibly the editor). With " +
        "injection 'player_controller': true focuses the viewport first so a HELD key survives the " +
        "engine's flush-on-focus-loss; default false. Focusing the viewport takes keyboard focus " +
        "from the editor window.",
    ),
  game_only: z
    .boolean()
    .optional()
    .default(false)
    .describe(
      "Deliver the key to the GAME without letting the editor's play-session shortcuts act on " +
        "it. The editor binds its PIE commands to plain keys — Stop is Escape by default — and " +
        "checks them BEFORE the game sees the key, so a Slate-injected Escape ENDS the PIE " +
        "session. true = for this one event the matching editor play-session command is " +
        "switched off (Slate preprocessors, focused widgets and the PlayerController still get " +
        "the key normally). Default false = real-keyboard behaviour. Each result reports " +
        "editor_play_command (the editor command bound to that key, if any) and " +
        "editor_play_command_suppressed.",
    ),
  pie_instance: PieInstance.describe(
    "Send to this PIE instance (pie_get_state worlds[].pie_instance; plugin protocol 17). Omitted " +
      "(default) = the first PIE world with a viewport, exactly as before. Given: refused when no " +
      "PIE world has that index (out_of_range, pie_instances[]) or it has no viewport (a dedicated " +
      "server; invalid_argument); with injection 'slate' the key is sent only when keyboard focus " +
      "is inside that instance's viewport after the focus_viewport policy ran — otherwise refused " +
      "(engine_busy), nothing sent; with 'player_controller' it goes to that world's first " +
      "PlayerController. Each result reports pie_instance and, under 'slate', pie_window {title, " +
      "screen_x, screen_y, width, height}.",
  ),
});

// Fans out one `pie_send_keystrokes` wire command per event, honoring per-event
// delay_ms server-side (matches the Python loop), and returns the aggregate.
const pieSendKeystrokes = defineTool<typeof pieSendKeystrokesInput>({
  name: "pie_send_keystrokes",
  domain: "pie",
  description:
    "Send one or more keyboard input events with optional delays. Each event " +
    "(key + 'pressed'/'released', optional delay_ms/modifiers) is sent in order; " +
    "delays are handled server-side so you get one response when done. " +
    "WARNING — ESCAPE ENDS PIE: the editor's 'Stop' play-session shortcut is Escape " +
    "by default and is evaluated before the game sees the key, so sending Escape " +
    "with the default injection stops the PIE session (exactly as a real key press " +
    "does). To press Escape IN the game (close a menu, open a pause screen) pass " +
    "game_only:true; a result that carries editor_play_command:'StopPlaySession' " +
    "with editor_play_command_suppressed:false means the key just stopped PIE. " +
    "During PIE events are injected at the Slate application level by default (injection:'slate'), " +
    "so input preprocessors, focused widgets and the game all see them like a real key press; " +
    "injection:'player_controller' is the old direct-to-PlayerController path that bypasses Slate. " +
    "Each per-event result reports injection (the path actually used — a mouse-button key or a " +
    "viewport-less PIE world falls back to player_controller with a note), handled, focus_changed " +
    "and focused_widget. Key events only: no character/text-entry events are generated, so this " +
    "does not type into text boxes. A key held as 'pressed' stays down until you send 'released'. " +
    "SEVERAL PIE WINDOWS: pie_instance (plugin protocol 17) names the PIE world to send to " +
    "(pie_get_state worlds[].pie_instance); without it the first PIE world with a viewport is used. " +
    'Example single tap: [{"key":"I","event_type":"pressed"},{"key":"I","event_type":"released","delay_ms":50}].',
  input: pieSendKeystrokesInput,
  handler: async (args, ctx: ToolContext) => {
    if (args.game_only) {
      // An older plugin ignores game_only — an Escape would stop PIE after all.
      const tooOld = await pluginTooOld(
        ctx.conn,
        PLUGIN_PROTOCOL.gameOnlyKeys,
        "pie_send_keystrokes game_only",
      );
      if (tooOld) return tooOld;
    }
    if (args.pie_instance !== undefined) {
      // An older plugin ignores pie_instance — the key would go to the first PIE world.
      const tooOld = await pluginTooOld(
        ctx.conn,
        PLUGIN_PROTOCOL.pieInputInstance,
        "pie_send_keystrokes pie_instance",
      );
      if (tooOld) return tooOld;
    }
    const events = args.actions;
    const results: unknown[] = [];
    for (const event of events) {
      const delayMs = event.delay_ms ?? 0;
      if (delayMs > 0) await sleep(delayMs);
      const params: Record<string, unknown> = {
        key: event.key,
        event_type: event.event_type,
        modifiers: event.modifiers ?? {},
        injection: args.injection,
      };
      if (args.focus_viewport !== undefined) params.focus_viewport = args.focus_viewport;
      if (args.game_only) params.game_only = true;
      if (args.pie_instance !== undefined) params.pie_instance = args.pie_instance;
      results.push(await ctx.conn.sendCommand("pie_send_keystrokes", params));
    }
    return { success: true, events_sent: results.length, results };
  },
});

const pieSendMouseInput = z.object({
  x: z.number().describe("X in coordinate_space units (default: PIE viewport pixels)."),
  y: z.number().describe("Y in coordinate_space units (default: PIE viewport pixels)."),
  event_type: z
    .enum(["move", "pressed", "released", "click", "wheel"])
    .default("move")
    .describe(
      '"move", "pressed", "released", "click" (move+press+release in one tick), or "wheel" ' +
        "(move + one wheel event of wheel_delta notches).",
    ),
  wheel_delta: z
    .number()
    .optional()
    .describe(
      'event_type "wheel" only (required there, non-zero): wheel notches. +1 = one notch away ' +
        "from the user (scroll up / toward a list's start), -1 = toward the user (down / toward " +
        "its end). Fractions allowed.",
    ),
  button: z
    .enum(["left", "right", "middle"])
    .default("left")
    .describe('"left", "right", or "middle" (for pressed/released/click).'),
  coordinate_space: z
    .enum(["viewport", "window", "screen"])
    .default("viewport")
    .describe(
      "'viewport' (default): pixels from the PIE game viewport's top-left. 'window': pixels from " +
        "the top-left of the window hosting the PIE viewport. 'screen': absolute desktop pixels.",
    ),
  modifiers: KeyModifiers.optional().describe(
    '{"shift","ctrl","alt","cmd"} booleans carried on the pointer event.',
  ),
  pie_instance: PieInstance.describe(
    "Send to this PIE instance (pie_get_state worlds[].pie_instance; plugin protocol 17). Omitted " +
      "(default) = the first PIE world with a viewport, exactly as before. Given: viewport / window " +
      "coordinates are mapped through THAT instance's viewport and window, and the event is sent " +
      "only if Slate would deliver it to that instance's window (or one of its child windows): " +
      "the mouse captor's window if a widget holds mouse capture, else the window Slate's hit test " +
      "finds at the point. Otherwise it is refused, nothing sent: engine_busy, window_covered:true, " +
      "an error starting 'click point covered by another window' (or 'mouse captured by another " +
      "window' / 'no window would receive the event at this point') naming both windows, with " +
      "pie_window, receiving_window and event_route. No such instance → out_of_range " +
      "(pie_instances[]); no viewport (a dedicated server) → invalid_argument. The harness never " +
      "reorders or activates windows to make a click land.",
  ),
});

const pieSendMouse = defineTool<typeof pieSendMouseInput>({
  name: "pie_send_mouse",
  domain: "pie",
  // Still one bridge command; the custom handler only adds the plugin-level check.
  command: "pie_send_mouse",
  description:
    "Send a mouse event at (x,y). Coordinates are PIE game-viewport pixels by default " +
    "(coordinate_space:'viewport' — origin at the viewport's top-left, the same pixels as a " +
    "game-viewport screenshot; a point outside the viewport is refused with out_of_range). " +
    "'window' = pixels from the top-left of the window hosting the PIE viewport (title bar / " +
    "toolbars included); 'screen' = absolute desktop pixels (the pre-GAP-076 behaviour, and the " +
    "only space usable outside PIE). event_type: 'move' (default), 'pressed', 'released', " +
    "'click' (move + press + release delivered in one editor tick — the reliable way to actuate " +
    "a UI button, since hover survives no tick in between), or 'wheel' (move + one mouse-wheel " +
    "event of wheel_delta notches at the point: +1 = one notch away from the user — a ScrollBox " +
    "scrolls toward its start/up; -1 = toward the user — toward its end/down; fractions allowed, " +
    "0 refused; it reaches the hit-tested widget path, e.g. the ScrollBox under a list item, or " +
    "the mouse captor — in game-only input mode the game viewport, which hands it to the " +
    "PlayerController as MouseWheelAxis / MouseScrollUp|Down; plugin protocol 7). button: 'left' " +
    "(default) / 'right' / 'middle' (ignored for wheel). modifiers {shift,ctrl,alt,cmd} ride " +
    "on the pointer event (what Slate/UMG widgets " +
    "read, e.g. ctrl+click); gameplay code that POLLS a modifier key needs that key held via " +
    "pie_send_keystrokes instead. Events enter at the Slate application (input preprocessors → " +
    "mouse captor or hit-tested widget → game viewport → PlayerController). The result reports " +
    "screen_x/screen_y, widget_under_point, over_pie_viewport, handled (for a wheel: whether a " +
    "widget consumed it — a ScrollBox reports handled only when it actually scrolled), " +
    "wheel_delta (wheel only), viewport_button_down and, " +
    "for a release, release_forced_to_viewport (true when the game had seen the press but Slate " +
    "routed the release elsewhere, so it was delivered to the game viewport directly). The real OS " +
    "cursor is not moved, and (on Windows) no window is activated or brought forward. With the PIE window " +
    "MINIMIZED a viewport/window-space event is refused (engine_busy, requires_visible_window:true, " +
    "nothing sent; plugin protocol 6+): Slate hit-tests on-screen window geometry and skips a " +
    "minimized window, so the click would land on the editor. The window need not be focused, in " +
    "front, or on the current virtual desktop. Keys (pie_send_keystrokes) and input actions " +
    "(pie_inject_input_action) work with the window minimized. SEVERAL PIE WINDOWS (net_mode " +
    "listen/client): pass pie_instance (plugin protocol 17) — the event is then sent only when " +
    "Slate would deliver it to that instance's window, else refused with an error starting " +
    "'click point covered by another window' (nothing sent); without it the first PIE world with a " +
    "viewport is used and the point is hit-tested across every window. Every result reports " +
    "pie_instance, pie_window {title, screen_x, screen_y, width, height}, receiving_window and " +
    "event_route ('mouse_captor' | 'hit_test' | 'none').",
  input: pieSendMouseInput,
  handler: async (a, ctx: ToolContext) => {
    if (a.pie_instance !== undefined) {
      // An older plugin ignores pie_instance — the event would go to the first PIE world, unchecked.
      const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.pieInputInstance, "pie_send_mouse pie_instance");
      if (tooOld) return tooOld;
    }
    const p: Record<string, unknown> = {
      x: a.x,
      y: a.y,
      event_type: a.event_type,
      button: a.button,
      coordinate_space: a.coordinate_space,
    };
    if (a.wheel_delta !== undefined) p.wheel_delta = a.wheel_delta;
    if (a.modifiers) p.modifiers = a.modifiers;
    if (a.pie_instance !== undefined) p.pie_instance = a.pie_instance;
    return ctx.conn.sendCommand("pie_send_mouse", p);
  },
});

// Reproduce a camera pose inside the LIVE PIE world and screenshot it. The
// deterministic, no-navigation capture rig: pair with editor_viewport_get_camera to
// turn a human-framed editor shot into a reproducible in-game screenshot. This is the
// sanctioned way to validate a fixed view in-game (docs/TESTING.md / CLAUDE.md "rig first").
const PoseVec3 = z.object({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});
const PoseRotator = z.object({
  pitch: z.number(),
  yaw: z.number(),
  roll: z.number(),
});

const pieCaptureFromPose = defineTool({
  name: "pie_capture_from_pose",
  domain: "pie",
  command: "pie_capture_from_pose",
  description:
    "Capture a screenshot from an EXACT camera pose inside the running game (PIE), through the " +
    "real game render path (the live game viewport: scene, the game's post-processing, HUD/UMG) — " +
    "no character or camera navigation. Puts a rig camera at the pose, points the local player's " +
    "view at it (instant) and, after every world tick, re-asserts it and writes the pose into the " +
    "player's camera cache — so the view does not depend on what the game does with the view " +
    "target (a spectator following another pawn, a cinematic). It then VERIFIES the pose against " +
    "the engine's record of the frame the viewport actually DREW (not against what it wrote): " +
    "three consecutive rendered frames must be within 1 unit / 0.1 degree of the request (and " +
    "0.05 degree of fov, when fov is passed) before the viewport is grabbed. The result reports " +
    "requested_pose, rendered_pose {location, rotation, fov, horizontal_fov}, pose_error " +
    "{location_units, rotation_degrees, fov_degrees}, pose_verified, viewport_size {x,y}, " +
    "image_size {x,y}, window_minimized, window_cloaked, render_requested, render_path " +
    "('window' | 'offscreen'), switched_to_offscreen, ui_layer_included, offscreen_size / " +
    "offscreen_size_source / offscreen_draws (offscreen only), " +
    "view_target_before (the GAME's view target), view_target_restored_to, restored / parked. " +
    "RENDER PATHS (render): 'window' grabs the PIE window — scene, post-processing, HUD AND the " +
    "Slate/UMG layer — and needs it un-minimized with a viewport of at least 64 x 64 (a minimized " +
    "window keeps reporting the pose as rendered, into a ~1-pixel viewport, so its frames never " +
    "count); 'offscreen' draws the game viewport client's frame (the same player view, " +
    "post-processing and HUD canvas, but NO Slate/UMG layer: ui_layer_included:false) into a " +
    "render target of width x height and needs no visible, focused or un-minimized window — the " +
    "pose is verified against the records that offscreen draw itself made, after at least 8 " +
    "offscreen draws; 'auto' (default) uses the window when it is usable and not cloaked (another " +
    "virtual desktop), else offscreen, and switches to offscreen if the window is minimized " +
    "mid-capture. Offscreen size: width/height, else the viewport's own size, else its last " +
    "usable size this session, else the Play settings' new-window size, else 1280 x 720. " +
    "require_ui:true refuses (engine_busy) instead of going offscreen. While an offscreen capture " +
    "runs, the real PIE viewport stops rendering the world for those few frames. " +
    "If the pose was not rendered at a usable size (the game overrides the view after the camera " +
    "cache, a locked FOV, the viewport is not drawing, render:'window' with a minimized or tiny " +
    "PIE window, the world is not ticking, PIE ended) the call FAILS with " +
    "engine_busy, writes no image, and the error result carries the same fields — it never returns " +
    "a picture of some other view or a degenerate image. A location/rotation that cannot be read is invalid_argument, " +
    "never the origin. restore:true (default) hands the view back to the game's own view target " +
    "and destroys the rig camera — also when an earlier restore:false call left the view parked. " +
    "restore:false PARKS the view: the rig camera stays, the pose stays enforced every tick (the " +
    "game cannot take the view back) until a later call with restore:true or the end of PIE. " +
    "Requires PIE running with a local player. Feed it location/rotation/fov/aspect from " +
    "editor_viewport_get_camera to reproduce a human-framed editor shot in-game. Returns " +
    "result.path (status 'captured' once the bridge confirms the file). An existing file " +
    "at the output path is replaced. This is the sanctioned way to get a reproducible in-game screenshot of " +
    "a fixed view for visual validation — never hand-fly the PIE camera to a spot and screenshot.",
  input: z.object({
    location: PoseVec3.describe(
      "Camera world location {x,y,z} — typically straight from editor_viewport_get_camera.",
    ),
    rotation: PoseRotator.describe("Camera rotation {pitch,yaw,roll}."),
    fov: z
      .number()
      .gt(0)
      .lt(180)
      .optional()
      .describe(
        "Horizontal field of view in degrees (0-180, exclusive). Omit to use the camera default (90). " +
          "Pass the editor viewport's fov to match framing. When passed, the rendered fov is verified.",
      ),
    aspect: z
      .number()
      .optional()
      .describe(
        "If set (>0), constrain the captured view to this aspect ratio (letterboxed) so framing matches " +
          "the source viewport exactly. Omit to fill the game window's native aspect.",
      ),
    restore: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "After capture, hand the view back to the game's own view target and destroy the rig camera " +
          "(default true) — this also un-parks a view an earlier restore:false call left parked. Set " +
          "false to leave the view parked AND enforced at the pose (for a recording, or repeated captures).",
      ),
    filename: z
      .string()
      .optional()
      .describe("Output filename. Default: timestamped MCP_PoseCapture_YYYYMMDD_HHMMSS.png."),
    directory: z
      .string()
      .optional()
      .describe("Output directory. Default: the project Screenshots folder."),
    render: z
      .enum(["auto", "window", "offscreen"])
      .optional()
      .describe(
        "Render path. 'auto' (default): the PIE window when it is usable and not cloaked, else " +
          "offscreen. 'window': only the PIE window (scene + HUD + Slate/UMG); fails when it is " +
          "minimized. 'offscreen': render the viewport client's frame without any window (no " +
          "Slate/UMG layer). Unattended passes (editor minimized / on another desktop) use 'auto'.",
      ),
    width: z
      .number()
      .int()
      .min(64)
      .max(8192)
      .optional()
      .describe(
        "Offscreen image width in pixels (64-8192); pass with height. Selects the offscreen path " +
          "under render:'auto'; refused with render:'window'.",
      ),
    height: z
      .number()
      .int()
      .min(64)
      .max(8192)
      .optional()
      .describe("Offscreen image height in pixels (64-8192); pass with width."),
    require_ui: z
      .boolean()
      .optional()
      .describe(
        "true = the image must include the Slate/UMG layer: refuse (engine_busy, nothing captured) " +
          "rather than render offscreen. Default false.",
      ),
  }),
  annotations: { readOnlyHint: true },
  handler: async (a, ctx) => {
    if ((a.width === undefined) !== (a.height === undefined)) {
      return envelopeError("pie_capture_from_pose: width and height go together", {
        code: ErrorCode.INVALID_ARGUMENT,
        hint: "Pass both width and height (the offscreen image size), or neither. Nothing was sent to the editor.",
      });
    }
    if (a.width !== undefined && a.render === "window") {
      return envelopeError(
        "pie_capture_from_pose: width/height size the OFFSCREEN render; render:'window' captures the window at its own size",
        {
          code: ErrorCode.INVALID_ARGUMENT,
          hint: "Drop width/height, or use render:'offscreen' (or 'auto'). Nothing was sent to the editor.",
        },
      );
    }
    // A protocol-5 binary ignores these parameters: render:'offscreen' / width+height
    // would silently become a window grab of another size, require_ui would be dropped.
    // ('auto' needs no gate: an old binary refuses a minimized window, as before.)
    if (a.render === "offscreen" || a.render === "window" || a.width !== undefined || a.require_ui !== undefined) {
      const tooOldOffscreen = await pluginTooOld(
        ctx.conn,
        PLUGIN_PROTOCOL.unattended,
        "pie_capture_from_pose render/width/height/require_ui",
      );
      if (tooOldOffscreen) return tooOldOffscreen;
    }
    // A plugin binary below this level reads the pose with an array-only parser:
    // the {x,y,z} object sent here becomes (0,0,0) and the capture "succeeds" from
    // the world origin. Refuse rather than return that picture.
    const tooOld = await pluginTooOld(
      ctx.conn,
      PLUGIN_PROTOCOL.renderedPoseCapture,
      "pie_capture_from_pose",
    );
    if (tooOld) return tooOld;
    // Wire shape: location {x,y,z}, rotation {pitch,yaw,roll} — OBJECTS, the same
    // shape editor_viewport_get_camera returns. The C++ handler parses exactly this
    // (MCPAutomationCommands_PoseCapture.cpp, ReadTriple); test/pose-capture.test.ts
    // pins both sides.
    const p: Record<string, unknown> = {
      location: a.location,
      rotation: a.rotation,
      restore: a.restore,
    };
    if (a.fov !== undefined) p.fov = a.fov;
    if (a.aspect !== undefined) p.aspect = a.aspect;
    if (a.filename) p.filename = a.filename;
    if (a.directory) p.directory = a.directory;
    if (a.render !== undefined) p.render = a.render;
    if (a.width !== undefined) p.width = a.width;
    if (a.height !== undefined) p.height = a.height;
    if (a.require_ui !== undefined) p.require_ui = a.require_ui;
    return ctx.conn.sendCommand("pie_capture_from_pose", p);
  },
});

// ── PIE video recording (capture primitive) ─────────────────────────────
//
// Records the live PIE viewport (UMG/HUD composited in) to an H.264 MP4 in the
// engine — no external binary. Lease-aware: you may record YOUR session (you
// hold the PIE lease) or an unleased one (e.g. a human started PIE by hand);
// you may never record another agent's session.

/** Refuse when ANOTHER session holds the PIE lease; null = allowed. */
function recordLeaseGuard(ctx: ToolContext, verb: string): Envelope | null {
  const snap = snapshot(sessionOf(ctx));
  if (snap.holder && !snap.you_hold) {
    return withLease(
      {
        status: "error",
        error_code: PIE_NOT_HOLDER,
        error:
          `The PIE session belongs to ${snap.holder.label} (they hold the PIE ` +
          `lease) — not ${verb} someone else's session. Acquire PIE with ` +
          `pie_start first.`,
      },
      leaseBlock("not_holder", {
        holder: snap.holder,
        message: "Recording is limited to your own (or an unleased) PIE session.",
      }),
    );
  }
  return null;
}

const pieRecordStart = defineTool({
  name: "pie_record_start",
  domain: "pie",
  description:
    "Start recording the live PIE viewport to an H.264 MP4 (in-engine encode — " +
    "3D scene + UMG/HUD as presented, cropped to the game viewport and downscaled " +
    "to fit width/height), WITH the game audio the player hears (the PIE world's " +
    "main-submix mix, AAC 192kbps, sample-clock-synced to the video timeline; " +
    "audio:false or a missing audio device degrades to video-only — see " +
    "result.audio/audio_note). Requires PIE running and a real RHI (refused with " +
    "feature_disabled under -nullrhi: no frames are rendered there). One recording " +
    "at a time; a hard max_duration_s watchdog auto-stops and finalizes the file " +
    "so a recording can never leak. Lease-aware: refused if another agent holds " +
    "the PIE lease. Returns recording_id + the output path; stop with " +
    "pie_record_stop to finalize and get metadata.",
  input: z.object({
    fps: z
      .number()
      .default(30)
      .describe(
        "Capture frame rate. 0 = every presented frame (true live rate — use for " +
          "fast/transient behaviour); default 30.",
      ),
    width: z
      .number()
      .int()
      .default(1280)
      .describe("Max output width; the viewport is downscaled to FIT width x height, preserving aspect."),
    height: z.number().int().default(720).describe("Max output height (default 720)."),
    bitrate_kbps: z
      .number()
      .int()
      .default(8000)
      .describe("H.264 target bitrate in kbps (default 8000 = crisp 720p30)."),
    audio: z
      .boolean()
      .default(true)
      .describe(
        "Capture the PIE world's game audio (main-submix mix — exactly what the " +
          "player hears) as a synced AAC track (default true). Set false for video-only.",
      ),
    max_duration_s: z
      .number()
      .default(120)
      .describe(
        "Hard watchdog: the recording auto-stops and finalizes after this many " +
          "seconds (1-600, default 120). Not the intended length — call " +
          "pie_record_stop when done.",
      ),
    filename: z
      .string()
      .default("")
      .describe("Output filename (.mp4 appended). Default: timestamped MCP_Recording_*.mp4."),
    directory: z
      .string()
      .default("")
      .describe("Output directory. Default: <Project>/Saved/MCPRecordings/."),
    wait_for_pie_s: z
      .number()
      .min(0)
      .max(120)
      .default(0)
      .describe(
        "Arm-and-wait: keep retrying for up to this many seconds until the PIE " +
          "world is up and presenting, then start recording within ~0.5s of the " +
          "first playable frame. Call pie_start and THIS immediately after (no " +
          "manual sleep) so the opening seconds of play are never missed. 0 = " +
          "fail fast if PIE is not ready.",
      ),
  }),
  handler: async (args, ctx: ToolContext) => {
    const refusal = recordLeaseGuard(ctx, "starting a recording of");
    if (refusal) return refusal;
    const p: Record<string, unknown> = {
      fps: args.fps,
      width: args.width,
      height: args.height,
      bitrate_kbps: args.bitrate_kbps,
      audio: args.audio,
      max_duration_s: args.max_duration_s,
    };
    if (args.filename) p.filename = args.filename;
    if (args.directory) p.directory = args.directory;

    // Errors that mean "PIE isn't presentable YET" — retriable while arming.
    // Anything else (feature_disabled, engine_busy from an active recording,
    // invalid_argument) is a real refusal and returns immediately.
    const armDeadline = Date.now() + args.wait_for_pie_s * 1000;
    for (;;) {
      const env = await ctx.conn.sendCommand("pie_record_start", p);
      if (env.status === "success") return env;
      const retriable =
        env.error_code === "not_in_pie" ||
        (env.error_code === "engine_busy" && /zero size/i.test(env.error ?? "")) ||
        (env.error_code === "internal" && /PIE scene viewport/i.test(env.error ?? ""));
      if (!retriable || Date.now() >= armDeadline || ctx.signal?.aborted) return env;
      await sleep(500);
    }
  },
});

const pieRecordArm = defineTool({
  name: "pie_record_arm",
  domain: "pie",
  description:
    "ARM the recorder: from now until pie_record_disarm, EVERY PIE session on " +
    "this editor records itself automatically — capture starts the moment the " +
    "PIE world is up (no arming latency, the opening seconds are captured) and " +
    "finalizes when PIE ends or max_duration_s elapses. Takes are auto-numbered " +
    "<base_name>_NN.mp4 in the output directory. If PIE is already running, " +
    "recording starts immediately. NOTE: applies to any PIE session on this " +
    "editor, whether started by you, a human in the editor, or another agent — " +
    "arm only with the operator's knowledge. Re-arming updates the settings.",
  input: z.object({
    base_name: z
      .string()
      .default("MCP_Take")
      .describe('Take-name prefix; files land as "<base_name>_01.mp4", "_02", ….'),
    fps: z.number().default(30).describe("Capture frame rate; 0 = every presented frame."),
    width: z.number().int().default(1280).describe("Max output width (fit, aspect preserved)."),
    height: z.number().int().default(720).describe("Max output height."),
    bitrate_kbps: z.number().int().default(8000).describe("H.264 bitrate in kbps."),
    audio: z
      .boolean()
      .default(true)
      .describe("Capture the player's game audio as a synced AAC track (default true)."),
    max_duration_s: z
      .number()
      .default(120)
      .describe("Per-take hard cap (1-600 s): the take finalizes past this even if PIE keeps running."),
    directory: z
      .string()
      .default("")
      .describe("Output directory. Default: <Project>/Saved/MCPRecordings/."),
  }),
  handler: async (args, ctx: ToolContext) => {
    const refusal = recordLeaseGuard(ctx, "arming auto-recording of");
    if (refusal) return refusal;
    const p: Record<string, unknown> = {
      base_name: args.base_name,
      fps: args.fps,
      width: args.width,
      height: args.height,
      bitrate_kbps: args.bitrate_kbps,
      audio: args.audio,
      max_duration_s: args.max_duration_s,
    };
    if (args.directory) p.directory = args.directory;
    return ctx.conn.sendCommand("pie_record_arm", p);
  },
});

const pieRecordDisarm = defineTool({
  name: "pie_record_disarm",
  domain: "pie",
  description:
    "Stop auto-recording future PIE sessions (undoes pie_record_arm). A take " +
    "that is currently recording keeps going — it still finalizes on PIE end, " +
    "the per-take cap, or pie_record_stop. Returns how many takes were recorded " +
    "while armed.",
  input: z.object({
    random_string: z.string().default("").describe("Unused placeholder (no-arg tool)."),
  }),
  annotations: { idempotentHint: true },
  handler: async (_args, ctx: ToolContext) => {
    const refusal = recordLeaseGuard(ctx, "disarming auto-recording of");
    if (refusal) return refusal;
    return ctx.conn.sendCommand("pie_record_disarm", {});
  },
});

const pieRecordStop = defineTool({
  name: "pie_record_stop",
  domain: "pie",
  description:
    "Stop the active PIE recording and finalize the MP4. Returns path, " +
    "width/height, frames_encoded, frames_dropped, duration_s, bytes, and " +
    "stop_reason. Recordings also auto-finalize on PIE end and on the " +
    "max_duration_s watchdog — a stop after that returns 'no recording in progress'.",
  input: z.object({
    random_string: z.string().default("").describe("Unused placeholder (no-arg tool)."),
  }),
  handler: async (_args, ctx: ToolContext) => {
    const refusal = recordLeaseGuard(ctx, "stopping a recording of");
    if (refusal) return refusal;
    return ctx.conn.sendCommand("pie_record_stop", {});
  },
});

const pieRecordStatus = bridgeTool({
  name: "pie_record_status",
  domain: "pie",
  description:
    "Check PIE recording state: whether a recording is active, its recording_id, " +
    "output path, elapsed_s, frames captured/encoded/dropped, and any encoder " +
    "error. Read-only.",
  input: z.object({
    random_string: z.string().default("").describe("Unused placeholder (no-arg tool)."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  params: () => ({}),
});

/** Sleep that resolves early (without throwing) when the request aborts. */
function abortableSleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

// The ergonomic one-shot: record N seconds of the live PIE session, then judge
// the clip against a stated expectation. Composite in the server layer per the
// harness doctrine — the C++ only ever sees pie_record_start/stop.
const pieAnalyze = defineTool({
  name: "pie_analyze",
  domain: "pie",
  description:
    "Record the live PIE session for duration_s and judge the clip against a " +
    "stated expected behaviour with a video-understanding model — the one-shot " +
    "composite over pie_record_start → wait → pie_record_stop → video_analyze. " +
    "Returns the recording metadata (path stays on disk) plus the structured " +
    "analysis (verdict, timestamped divergences, per-criterion results). Drive " +
    "the scenario yourself (pie_send_keystrokes / pie_inject_input_action) while " +
    "it records — this call occupies the session for its whole duration. " +
    "Requires PIE running, a real RHI, and GEMINI_API_KEY. Expect duration_s + " +
    "tens of seconds of latency (upload + inference); for anything intricate " +
    "prefer the explicit pie_record_* + video_analyze sequence.",
  input: z.object({
    expected_behavior: z
      .string()
      .describe("What SHOULD happen during the recorded window, in plain language."),
    criteria: z
      .array(z.string())
      .default([])
      .describe("Optional explicit checks, judged individually."),
    duration_s: z
      .number()
      .min(1)
      .max(120)
      .default(10)
      .describe("How long to record before analyzing (1-120 s, default 10)."),
    capture_fps: z
      .number()
      .default(30)
      .describe("Recorder frame rate; 0 = every presented frame (default 30)."),
    width: z.number().int().default(1280).describe("Max output width (fit, aspect preserved)."),
    height: z.number().int().default(720).describe("Max output height."),
    analysis_fps: z
      .number()
      .default(0)
      .describe("Model sampling fps (default: server config, normally 1). ~300 tokens/sampled-second."),
    model: z.string().default("").describe("Video model id override."),
  }),
  handler: async (args, ctx: ToolContext) => {
    const refusal = recordLeaseGuard(ctx, "recording/analyzing");
    if (refusal) return refusal;

    const startEnv = await ctx.conn.sendCommand("pie_record_start", {
      fps: args.capture_fps,
      width: args.width,
      height: args.height,
      // Bound the recording just past the requested window so a dropped
      // connection can never leave it running unattended.
      max_duration_s: Math.min(600, args.duration_s + 30),
    });
    if (startEnv.status !== "success") return startEnv;

    await abortableSleep(args.duration_s * 1000, ctx.signal);

    const stopEnv = await ctx.conn.sendCommand("pie_record_stop", {});
    if (stopEnv.status !== "success" || !isRecord(stopEnv.result)) return stopEnv;
    const path = typeof stopEnv.result.path === "string" ? stopEnv.result.path : "";
    if (!path) {
      return { status: "error", error: "pie_record_stop returned no file path.", result: stopEnv.result };
    }

    const analysis = await analyzeVideoFile({
      path,
      expected_behavior: args.expected_behavior,
      criteria: args.criteria,
      analysis_fps: args.analysis_fps,
      model: args.model,
    });
    return {
      status: analysis.status ?? "success",
      ...(typeof analysis.error === "string" ? { error: analysis.error } : {}),
      result: { recording: stopEnv.result, analysis: analysis.result ?? null },
    };
  },
});

const pieInjectInputAction = bridgeTool({
  name: "pie_inject_input_action",
  domain: "pie",
  description:
    "Inject an Enhanced Input action into the live PIE player (a one-shot press). " +
    "This is the typed way to trigger event-driven actions — jump, traversal/vault, " +
    "dash — that synthetic keystrokes (pie_send_keystrokes) can't fire (only " +
    "continuous/axis input survives key simulation). Pass the /Game/... path of the " +
    "UInputAction (IA_*) and an optional value (default 1.0 = pressed).",
  input: z.object({
    action_path: z
      .string()
      .describe("/Game/... path of the UInputAction asset (e.g. an IA_* action)."),
    value: z
      .number()
      .default(1.0)
      .describe("Raw action value to inject (default 1.0; non-zero = pressed)."),
  }),
  params: (a) => ({ action_path: a.action_path, value: a.value }),
});

export const pieTools: ToolDef[] = [
  pieStart,
  pieStop,
  pieLeaseRelease,
  pieGetState,
  pieQuery,
  pieSendKeystrokes,
  pieSendMouse,
  pieCaptureFromPose,
  pieInjectInputAction,
  pieRecordStart,
  pieRecordArm,
  pieRecordDisarm,
  pieRecordStop,
  pieRecordStatus,
  pieAnalyze,
];
