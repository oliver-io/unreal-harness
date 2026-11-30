/**
 * PIE lease keep-alive.
 *
 * The lease ({@link ./lease.ts}) is keyed by MCP client session — a different
 * process from both the editor and the PIE world — so a PIE crash or an editor
 * crash is invisible to it: the lease would stay "held" until the 10-min TTL,
 * stalling every other agent in the meantime. This reconciler closes that gap.
 *
 * While the lease is held it polls the editor's actual PIE state and feeds it to
 * `noteLiveness`, which releases the holder early when its session is gone
 * (crashed, manually stopped, never started, or the editor went away). When no
 * lease is held it does no bridge work — zero steady-state cost.
 *
 * The probe is gate-aware: `mcp_status` (which bypasses the boot gate) first, so a
 * down/booting editor is reported as `unreachable` immediately instead of blocking
 * the tick on the readiness gate.
 *
 * It is also occupancy-aware: the bridge answers one connection at a time, and
 * while it is serving a long command of ours (a long `editor_python_run`) nothing
 * else is answered. That is a busy editor, not a missing one — see
 * {@link BridgeOccupancy} and BUGS GAP-117.
 */

import { getConnection, type BridgeOccupancy } from "../bridge/connection.ts";
import { isRecord, type Envelope } from "../bridge/envelope.ts";
import { config } from "../config.ts";
import { log } from "../log.ts";
import { isLeaseHeld, noteLiveness, type LivenessState } from "./lease.ts";

/** What the probe needs from the bridge connection (an `UnrealConnection`; a fake in tests). */
export interface ProbeTarget {
  sendCommand(command: string, params?: Record<string, unknown>): Promise<Envelope>;
  occupancy(): BridgeOccupancy;
}

/** Read the editor's PIE state for the lease. Exported for tests. */
export async function probeLiveness(conn: ProbeTarget): Promise<LivenessState> {
  // The bridge is serving one of our commands right now: a probe could only queue
  // behind it and time out. The editor is up (that command's connection opened);
  // if it dies, the command's socket drops, it settles, and the next tick probes.
  const before = conn.occupancy();
  if (before.inFlight > 0) return "busy";
  // A probe that fails while a command of ours was on the bridge for part of it
  // (it started after the check above, or finished during the probe) was queued
  // behind that command — busy, not down.
  const failed = (): LivenessState => {
    const after = conn.occupancy();
    return after.inFlight > 0 || after.settled !== before.settled ? "busy" : "unreachable";
  };

  // mcp_status bypasses the boot gate → fast, and never blocks on readiness.
  const status = await conn.sendCommand("mcp_status", {});
  if (status.status === "error") return failed();
  const ready = isRecord(status.result) && status.result.ready === true;
  if (!ready) return "unreachable"; // editor down or still booting → not usable

  // The game thread is still running a command the bridge stopped waiting for (a
  // long Python script): every game-thread command — pie_get_state included — is
  // refused with engine_busy until it returns. The editor is up; do not let that
  // refusal count toward the "editor down" eviction.
  const running = isRecord(status.result) ? status.result.game_thread_command : undefined;
  if (isRecord(running) && running.abandoned === true) return "busy";

  const env = await conn.sendCommand("pie_get_state", {});
  if (env.status === "error") return failed();
  return isRecord(env.result) && env.result.is_running === true ? "running" : "stopped";
}

/** Start the keep-alive loop. Returns a stopper for clean shutdown. */
export function startPieReconciler(): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    try {
      if (isLeaseHeld()) {
        const verdict = noteLiveness(await probeLiveness(getConnection()));
        if (verdict.released) {
          log.info(`PIE reconciler reclaimed the lease (${verdict.reason})`);
        }
      }
    } catch (err) {
      log.debug(
        `PIE reconciler probe failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!stopped) timer = setTimeout(tick, config.pieLivenessPollMs);
  };

  timer = setTimeout(tick, config.pieLivenessPollMs);
  log.info(`PIE lease reconciler started (poll ${config.pieLivenessPollMs}ms while held)`);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
