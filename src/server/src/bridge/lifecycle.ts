/**
 * Process lifecycle guards.
 *
 * Under streamable-HTTP the server is a long-lived standalone process; the
 * client and the editor bridge come and go independently and neither should
 * tear us down. We install:
 *   1. an engine-health watchdog (LOG-ONLY — a missing editor is transient),
 *   2. signal handlers (SIGINT/SIGTERM/SIGBREAK) for clean shutdown,
 *   3. a final cleanup hook.
 */

import { config } from "../config.ts";
import { log } from "../log.ts";

const PROBE_INTERVAL_MS = 5_000;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_GRACE_MS = 15_000;
/** Consecutive "busy" probes (connected, no reply) before one warning is logged. */
const BUSY_WARN_STREAK = 9;

let shuttingDown = false;
let cleanup: (() => void) | undefined;

export type EnginePhase = "down" | "initializing" | "interactive";

/**
 * The editor process is alive but cannot serve commands right now.
 *   modal_dialog — the plugin reports an engine modal dialog parking the game
 *                  thread (`mcp_status.modal_dialog`); `editor_modal_dismiss` closes it.
 *   unresponsive — the bridge accepts TCP connections (or its process is provably
 *                  alive) but does not answer: a long-running command, a hang, or a
 *                  plugin too old to report the dialog blocking it.
 */
export interface EditorBlocked {
  reason: "modal_dialog" | "unresponsive";
  /** Epoch ms since when the editor has been in this state. */
  since: number;
  title?: string;
  text?: string;
  buttons?: string[];
}

/** The watchdog's latest view of the editor bridge (see getLastEditorStatus). */
export interface EditorStatusSnapshot {
  phase: EnginePhase;
  /** Raw `result` payload of the last `mcp_status` reply; null when unreachable/unparsed. */
  status: Record<string, unknown> | null;
  /** Epoch ms when the probe that produced this snapshot completed. */
  probedAt: number;
  /**
   * Set when the editor is alive-but-blocked — the state that used to be reported
   * as `phase:"down"` once the bridge's 5-slot listen backlog filled with
   * unanswered probes. Absent/null = not blocked.
   */
  blocked?: EditorBlocked | null;
}

let lastEditorStatus: EditorStatusSnapshot | null = null;

/**
 * WHICH editor process the snapshot describes (GAP-141). `since` is the epoch ms
 * at which this server first got an answer from that process id — not the
 * process's own start time, which the plugin does not report. A caller that
 * stopped and launched an editor tells the new one from the old by a changed
 * `pid` or by `since` later than its launch.
 */
export interface EditorIdentity {
  pid: number;
  since: number;
}

let editorIdentity: EditorIdentity | null = null;

/** Identity after one more snapshot. Pure. A snapshot without a pid keeps the identity unless it says "down". */
export function identityAfter(
  prev: EditorIdentity | null,
  snapshot: EditorStatusSnapshot | null,
  now: number,
): EditorIdentity | null {
  if (!snapshot || snapshot.phase === "down") return null;
  const pid = pidOf(snapshot);
  if (pid === undefined) return prev;
  return prev && prev.pid === pid ? prev : { pid, since: now };
}

/**
 * The cached snapshot, unless the editor process it describes no longer exists —
 * then "down", observed now (GAP-141). Pure.
 *
 * The watchdog probes every PROBE_INTERVAL_MS, so between two probes the cache is
 * up to that old. An editor that was stopped (or crashed, or was killed) in that
 * window used to stay "interactive" until the next probe, and a caller that
 * stopped and relaunched an editor and then asked "is it up?" was told yes —
 * about the process it had just killed. The plugin reports its process id, and
 * asking the OS whether that process exists costs one syscall, so every read
 * checks it: a stop invalidates the cache at once, whoever did the stopping.
 * A snapshot without a pid (an old plugin, or never answered) is returned as cached.
 */
export function withoutDeadEditor(
  snapshot: EditorStatusSnapshot | null,
  now: number,
  pidAlive: (pid: number) => boolean = defaultPidAlive,
): EditorStatusSnapshot | null {
  if (!snapshot || snapshot.phase === "down") return snapshot;
  const pid = pidOf(snapshot);
  if (pid === undefined || pidAlive(pid)) return snapshot;
  return { phase: "down", status: null, probedAt: now, blocked: null };
}

/**
 * Most recent watchdog probe result, for the plain-HTTP `/status` surface
 * (`status/http.ts`) — no extra editor traffic. Null until the first probe
 * completes (the watchdog waits PROBE_GRACE_MS after boot). A snapshot whose
 * editor process is gone is replaced by "down" here (see withoutDeadEditor).
 */
export function getLastEditorStatus(
  now: number = Date.now(),
  pidAlive: (pid: number) => boolean = defaultPidAlive,
): EditorStatusSnapshot | null {
  const current = withoutDeadEditor(lastEditorStatus, now, pidAlive);
  if (current !== lastEditorStatus) {
    log.info(`editor process ${pidOf(lastEditorStatus)} is gone — status is "down" until a probe answers`);
    lastEditorStatus = current;
    editorIdentity = null;
  }
  return lastEditorStatus;
}

/** Which editor process `getLastEditorStatus()` describes; null when down or when the plugin reports no pid. */
export function getEditorIdentity(): EditorIdentity | null {
  return editorIdentity;
}

/**
 * Probe outcome. "busy" is internal to the watchdog: the TCP connect SUCCEEDED
 * but no reply arrived within PROBE_TIMEOUT_MS. The editor's bridge serves one
 * connection at a time on a single thread, so while it is executing a command
 * that takes longer than the probe timeout (a multi-megabyte read, an import, a
 * compile) every other connection — this probe included — waits in the listen
 * backlog. That is a busy editor, not a missing one; reporting it as "down"
 * made the log flap "unreachable" under sustained load while calls succeeded.
 */
type ProbePhase = EnginePhase | "busy";

/** Probe the bridge: phase "down" | "initializing" | "interactive" | "busy" + raw mcp_status result. */
async function probeEngineState(): Promise<{
  phase: ProbePhase;
  status: Record<string, unknown> | null;
}> {
  let socket: Awaited<ReturnType<typeof Bun.connect>> | undefined;
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    const chunks: Uint8Array[] = [];
    const finish = (phase: ProbePhase, status: Record<string, unknown> | null = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.end();
      } catch {
        /* closed */
      }
      resolve({ phase, status });
    };
    const timer = setTimeout(
      () => finish(chunks.length ? "initializing" : connected ? "busy" : "down"),
      PROBE_TIMEOUT_MS,
    );

    Bun.connect({
      hostname: config.bridgeHost,
      port: config.bridgePort,
      socket: {
        open(s) {
          connected = true;
          // One line + a line feed (./framing.ts); the tiny reply is read either way.
          s.write(JSON.stringify({ type: "mcp_status", params: {} }) + "\n");
        },
        data(_s, data) {
          chunks.push(data);
          try {
            const resp = JSON.parse(new TextDecoder().decode(concat(chunks)));
            const result =
              resp?.result && typeof resp.result === "object" && !Array.isArray(resp.result)
                ? (resp.result as Record<string, unknown>)
                : null;
            const ready = result?.ready === true;
            finish(ready ? "interactive" : "initializing", result);
          } catch {
            /* partial — keep waiting for timeout or more data */
          }
        },
        error: () => finish("down"),
        connectError: () => finish("down"),
      },
    })
      .then((s) => {
        socket = s;
      })
      .catch(() => finish("down"));
  });
}

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only probes existence/permission
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** The editor process id the plugin last reported, if any. */
function pidOf(snapshot: EditorStatusSnapshot | null): number | undefined {
  const pid = snapshot?.status?.pid;
  return typeof pid === "number" && pid > 0 ? pid : undefined;
}

function modalBlockOf(status: Record<string, unknown> | null, now: number): EditorBlocked | null {
  const modal = status?.modal_dialog;
  if (typeof modal !== "object" || modal === null || Array.isArray(modal)) return null;
  const m = modal as Record<string, unknown>;
  if (m.active !== true) return null;
  const blockedFor = typeof m.blocked_for_ms === "number" ? m.blocked_for_ms : 0;
  const out: EditorBlocked = { reason: "modal_dialog", since: now - blockedFor };
  if (typeof m.title === "string") out.title = m.title;
  if (typeof m.text === "string") out.text = m.text;
  if (Array.isArray(m.buttons)) out.buttons = m.buttons.filter((b): b is string => typeof b === "string");
  return out;
}

/**
 * Fold one probe result into the snapshot `/status` serves. Pure.
 *
 * The distinction this draws is "alive but blocked" vs "down":
 *   - an ANSWERED probe is the truth; a reported modal dialog marks it blocked;
 *   - a probe that CONNECTED but got no answer ("busy") means the process is
 *     alive — the previous phase is kept and the snapshot is marked unresponsive;
 *     — unless the process the previous snapshot described is provably GONE: then
 *     whatever accepted the connection is another editor that has not answered yet
 *     (one that is starting), and nothing of the old snapshot is kept (GAP-141);
 *   - a REFUSED probe is only "down" if the editor process is not provably alive.
 *     The bridge's listen backlog holds 5 connections, so a blocked editor starts
 *     refusing after a few unanswered probes; when the plugin has told us its pid
 *     and that process still exists, the editor is blocked, not gone.
 */
export function classifyProbe(
  prev: EditorStatusSnapshot | null,
  probe: { phase: ProbePhase; status: Record<string, unknown> | null },
  now: number,
  pidAlive: (pid: number) => boolean = defaultPidAlive,
): EditorStatusSnapshot {
  const keepAsUnresponsive = (): EditorStatusSnapshot => ({
    phase: prev && prev.phase !== "down" ? prev.phase : "initializing",
    status: prev?.status ?? null,
    probedAt: now,
    blocked:
      prev?.blocked?.reason === "unresponsive" ? prev.blocked : { reason: "unresponsive", since: now },
  });

  const pid = pidOf(prev);
  if (probe.phase === "busy") {
    if (pid !== undefined && !pidAlive(pid)) {
      return {
        phase: "initializing",
        status: null,
        probedAt: now,
        blocked: { reason: "unresponsive", since: now },
      };
    }
    return keepAsUnresponsive();
  }
  if (probe.phase === "down") {
    if (pid !== undefined && pidAlive(pid)) return keepAsUnresponsive();
    return { phase: "down", status: null, probedAt: now, blocked: null };
  }
  return {
    phase: probe.phase,
    status: probe.status,
    probedAt: now,
    blocked: modalBlockOf(probe.status, now),
  };
}

async function watchdogLoop(): Promise<void> {
  await sleep(PROBE_GRACE_MS);
  let last: string | undefined;
  let busyStreak = 0;
  let lastBlocked: string | undefined;
  while (!shuttingDown) {
    const probe = await probeEngineState();
    const phase = probe.phase;
    const snapshot = classifyProbe(lastEditorStatus, probe, Date.now());
    lastEditorStatus = snapshot;
    editorIdentity = identityAfter(editorIdentity, snapshot, snapshot.probedAt);

    const blockedNow = snapshot.blocked?.reason;
    if (blockedNow === "modal_dialog" && lastBlocked !== "modal_dialog") {
      log.warn(
        `editor is blocked by a modal dialog: "${snapshot.blocked?.title ?? ""}" — tool calls fail ` +
          "with engine_modal_dialog until it is closed (editor_modal_dismiss)",
      );
    } else if (!blockedNow && lastBlocked === "modal_dialog") {
      log.info("editor modal dialog closed");
    }
    lastBlocked = blockedNow;

    if (blockedNow === "unresponsive") {
      // Alive but unanswered: the bridge thread is occupied by a command (or the
      // editor is hung). The snapshot keeps its phase and is marked blocked; say
      // so once if it persists, since a hung editor looks the same from here.
      busyStreak += 1;
      if (busyStreak === BUSY_WARN_STREAK) {
        log.warn(
          `engine bridge is alive but has not answered mcp_status for ~` +
            `${Math.round((BUSY_WARN_STREAK * (PROBE_INTERVAL_MS + PROBE_TIMEOUT_MS)) / 1000)}s — ` +
            "a long-running command, or a hung editor",
        );
      }
      await sleep(PROBE_INTERVAL_MS);
      continue;
    }
    busyStreak = 0;
    if (phase !== last) {
      if (phase === "down") log.warn("engine bridge unreachable — tool calls will fail until the editor is back");
      else if (phase === "initializing") log.info("editor initializing — real tool calls PEND at the boot gate");
      else log.info("editor interactive — boot gate open");
      last = phase;
    }
    await sleep(PROBE_INTERVAL_MS);
  }
}

function shutdown(reason: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log.warn(`shutting down — ${reason}`);
  try {
    cleanup?.();
  } catch {
    /* ignore */
  }
  process.exit(0);
}

export function startLifecycleGuards(onCleanup?: () => void): void {
  cleanup = onCleanup;
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGBREAK", () => shutdown("SIGBREAK"));
  void watchdogLoop();
  log.info(
    `lifecycle guards armed (probe tcp://${config.bridgeHost}:${config.bridgePort}, ` +
      `interval ${PROBE_INTERVAL_MS / 1000}s, mode=log-only)`,
  );
}

// ── test hooks ──────────────────────────────────────────────────────────
export const __test = {
  setLastEditorStatus(s: EditorStatusSnapshot | null) {
    lastEditorStatus = s;
    editorIdentity = identityAfter(editorIdentity, s, s?.probedAt ?? 0);
  },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
