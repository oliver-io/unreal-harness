/**
 * GAP-117 — a holder lost the PIE lease because one of its own tool calls ran long.
 *
 * The chain this reproduces: the editor bridge serves ONE connection at a time, and
 * while it waits for a long `editor_python_run` (270 s, `timeout_ms: 480000`) it
 * answers nothing else. The lease keep-alive's `mcp_status` probe therefore failed,
 * was read as "editor unreachable", and after `pieEditorDownGraceMs` the lease was
 * evicted as `editor_down` — so the holder's next `pie_stop` got `pie_lease_lost`,
 * and (the eviction record being consumed) the retry went through as a stop on a
 * free lease.
 *
 * Arrange: one injected clock for the lease and session liveness; a fake bridge
 * whose occupancy and replies the test sets (no sockets, no waits) — plus, for the
 * occupancy counter itself, a real `UnrealConnection` against a local mock bridge
 * on an ephemeral port.
 * Observe: the lease's read surface and the envelopes `pie_start` / `pie_stop` return.
 */

import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../src/config.ts";
import { UnrealConnection, type BridgeOccupancy } from "../src/bridge/connection.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { isLeaseHeld, noteLiveness, release, snapshot, __test } from "../src/pie/lease.ts";
import { probeLiveness } from "../src/pie/reconciler.ts";
import { beginCall, streamClosed, streamOpened } from "../src/session/liveness.ts";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";

let t = 7_000_000;
beforeEach(() => {
  __test.reset();
  t = 7_000_000;
  __test.setClock(() => t);
});
afterAll(() => __test.resetClock());

const POLL = config.pieLivenessPollMs;
const DOWN_GRACE = config.pieEditorDownGraceMs;
const LONG_CALL_MS = 270_000; // the reported editor_python_run

const UNANSWERED: Envelope = {
  status: "error",
  error: "Command 'mcp_status' did not return a response in time (recv timeout after 30000ms).",
};

/**
 * A fake bridge connection. `bridge` says what the editor does right now:
 *   serving    — its single thread is serving one of our commands → probes unanswered
 *   gone       — the process is gone → every connection refused
 *   pie        — idle and answering; PIE running
 */
function fakeBridge() {
  const state = {
    bridge: "pie" as "serving" | "gone" | "pie",
    occupancy: { inFlight: 0, settled: 0 } as BridgeOccupancy,
    sent: [] as string[],
    pieRunning: false,
  };
  const conn = {
    occupancy: () => ({ ...state.occupancy }),
    sendCommand: async (command: string, _params: Record<string, unknown> = {}): Promise<Envelope> => {
      state.sent.push(command);
      if (state.bridge !== "pie") return command === "mcp_status" ? UNANSWERED : { status: "error", error: "refused" };
      if (command === "mcp_status") return { status: "success", result: { ready: true, game_thread_command: null } };
      if (command === "pie_get_state") return { status: "success", result: { is_running: state.pieRunning } };
      if (command === "pie_start") {
        state.pieRunning = true;
        return { status: "success", result: { status: "starting", session_id: "PIE-1" } };
      }
      if (command === "pie_stop") {
        state.pieRunning = false;
        return { status: "success", result: { status: "stopping", session_id: "PIE-1" } };
      }
      return { status: "success", result: {} };
    },
  };
  /** One of our commands is put on the bridge (its connection opened). */
  const commandStarts = () => {
    state.bridge = "serving";
    state.occupancy.inFlight += 1;
  };
  /** It got its reply (or its socket dropped, or it timed out). */
  const commandSettles = (after: "pie" | "gone" = "pie") => {
    state.occupancy.inFlight -= 1;
    state.occupancy.settled += 1;
    state.bridge = after;
  };
  return { conn, state, commandStarts, commandSettles };
}

/** One reconciler tick, POLL ms after the last (what startPieReconciler does). */
async function tick(conn: Parameters<typeof probeLiveness>[0]) {
  t += POLL;
  if (isLeaseHeld()) noteLiveness(await probeLiveness(conn));
}

const registry = buildRegistry();
async function call(name: string, raw: Record<string, unknown>, sessionId: string, conn: unknown): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId } as unknown as ToolContext);
}

/** pie_start as session H, then the first keep-alive tick confirms PIE is running. */
async function startPie(b: ReturnType<typeof fakeBridge>) {
  streamOpened("H");
  const started = await call("pie_start", { requester: "holder" }, "H", b.conn);
  expect(started.result.pie_lease.state).toBe("started");
  await tick(b.conn);
  expect(snapshot("H").you_hold).toBe(true);
}

describe("a long call of the holder's own does not cost it the lease", () => {
  test("270 s editor_python_run, then the FIRST pie_stop is forwarded", async () => {
    const b = fakeBridge();
    await startPie(b);

    const endCall = beginCall("H"); // the long editor_python_run, as server.ts wraps it
    b.commandStarts();
    const probesBefore = b.state.sent.filter((c) => c === "mcp_status").length;
    for (let elapsed = 0; elapsed < LONG_CALL_MS; elapsed += POLL) {
      await tick(b.conn);
      expect(snapshot("H").you_hold).toBe(true);
    }
    // No probe was even sent while the bridge was serving the call: it would only
    // have queued behind it.
    expect(b.state.sent.filter((c) => c === "mcp_status")).toHaveLength(probesBefore);
    b.commandSettles();
    endCall();
    await tick(b.conn);

    const stopped = await call("pie_stop", {}, "H", b.conn);
    expect(stopped.status).toBe("success");
    expect(stopped.error_code).toBeUndefined();
    expect(stopped.result.pie_lease.state).toBe("released");
    expect(b.state.sent.filter((c) => c === "pie_stop")).toHaveLength(1);
  });

  test("a probe that raced the call (sent just before it, unanswered during it) is busy, not down", async () => {
    const b = fakeBridge();
    await startPie(b);
    // The command opens while the probe's mcp_status is waiting, and is still running when it fails.
    const racing = {
      occupancy: b.conn.occupancy,
      sendCommand: async (command: string) => {
        if (command === "mcp_status") b.commandStarts();
        return b.conn.sendCommand(command);
      },
    };
    expect(await probeLiveness(racing)).toBe("busy");
    // ...or finished during it (the probe was queued behind it).
    b.commandSettles();
    const finishedDuring = {
      occupancy: b.conn.occupancy,
      sendCommand: async (command: string) => {
        if (command === "mcp_status") {
          b.commandStarts();
          b.state.bridge = "serving";
          const env = await b.conn.sendCommand(command);
          b.commandSettles();
          return env;
        }
        return b.conn.sendCommand(command);
      },
    };
    expect(await probeLiveness(finishedDuring)).toBe("busy");
  });

  test("the defect: a probe blind to occupancy evicts the busy holder as editor_down", async () => {
    // What the keep-alive did before GAP-117: the unanswered probe read as "unreachable".
    const b = fakeBridge();
    await startPie(b);
    const blind = { occupancy: () => ({ inFlight: 0, settled: 0 }), sendCommand: b.conn.sendCommand };
    const endCall = beginCall("H");
    b.commandStarts();
    for (let elapsed = 0; elapsed < LONG_CALL_MS; elapsed += POLL) await tick(blind);
    b.commandSettles();
    endCall();
    expect(isLeaseHeld()).toBe(false);

    const first = await call("pie_stop", {}, "H", b.conn);
    expect(first.error_code).toBe("pie_lease_lost");
    expect(first.error).toContain("editor became unreachable");
    expect(b.state.sent).not.toContain("pie_stop");
    // ...and the retry is a stop on a free lease, which IS forwarded — the reported "second one works".
    const second = await call("pie_stop", {}, "H", b.conn);
    expect(second.status).toBe("success");
    expect(b.state.sent.filter((c) => c === "pie_stop")).toHaveLength(1);
  });
});

describe("a dead editor or an abandoned lease still loses it", () => {
  test("editor gone with nothing of ours on the bridge → editor_down after the grace", async () => {
    const b = fakeBridge();
    await startPie(b);
    b.state.bridge = "gone";
    await tick(b.conn); // first unreachable observation starts the down clock
    for (let waited = 0; waited <= DOWN_GRACE; waited += POLL) await tick(b.conn);
    expect(isLeaseHeld()).toBe(false);
    expect(release("H")).toMatchObject({ outcome: "evicted", reason: "editor_down" });
  });

  test("editor dies DURING the long call: the call settles, then editor_down after the grace", async () => {
    const b = fakeBridge();
    await startPie(b);
    const endCall = beginCall("H");
    b.commandStarts();
    for (let elapsed = 0; elapsed < 60_000; elapsed += POLL) await tick(b.conn);
    expect(isLeaseHeld()).toBe(true);
    b.commandSettles("gone"); // its socket dropped
    endCall();
    await tick(b.conn);
    for (let waited = 0; waited <= DOWN_GRACE; waited += POLL) await tick(b.conn);
    expect(isLeaseHeld()).toBe(false);
    expect(release("H")).toMatchObject({ outcome: "evicted", reason: "editor_down" });
  });

  test("a killed holder loses it even while the bridge is busy with another session's call", async () => {
    const b = fakeBridge();
    await startPie(b);
    streamClosed("H"); // client killed: its event stream drops, it says nothing more
    const endOther = beginCall("OTHER");
    b.commandStarts();
    for (let waited = 0; waited <= config.sessionGoneGraceMs + POLL; waited += POLL) await tick(b.conn);
    expect(isLeaseHeld()).toBe(false);
    expect(release("H")).toMatchObject({ reason: "session_gone" });
    b.commandSettles();
    endOther();
  });

  test("a holder that just stops calling (stream open, nothing in flight) lapses after the TTL", async () => {
    const b = fakeBridge();
    await startPie(b);
    for (let waited = 0; waited <= config.pieLeaseTtlMs; waited += POLL) await tick(b.conn);
    expect(isLeaseHeld()).toBe(false);
    expect(release("H")).toMatchObject({ outcome: "reclaimed", reason: "expired" });
  });
});

// ── the occupancy counter on a real connection ──────────────────────────────

let stopServer: (() => void) | undefined;
afterEach(() => {
  stopServer?.();
  stopServer = undefined;
});

describe("UnrealConnection.occupancy", () => {
  test("counts a command from send to reply; status probes and refused connects never count", async () => {
    let releaseSlow: (() => void) | undefined;
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          const cmd = JSON.parse(new TextDecoder().decode(data).trim()) as { type: string };
          const reply = (r: unknown) => socket.write(JSON.stringify(r) + "\n");
          if (cmd.type === "mcp_status") return void reply({ status: "success", result: { ready: true } });
          releaseSlow = () => reply({ status: "success", result: { done: true } });
        },
      },
    });
    stopServer = () => server.stop(true);
    const conn = new UnrealConnection("127.0.0.1", server.port);
    expect(conn.occupancy()).toEqual({ inFlight: 0, settled: 0 });

    await conn.sendCommand("mcp_status", {});
    expect(conn.occupancy()).toEqual({ inFlight: 0, settled: 0 });

    const slow = conn.sendCommand("editor_python_run", { source: "x" });
    for (let i = 0; i < 200 && !releaseSlow; i++) await Bun.sleep(5);
    expect(conn.occupancy()).toEqual({ inFlight: 1, settled: 0 });
    releaseSlow!();
    expect((await slow).status).toBe("success");
    expect(conn.occupancy()).toEqual({ inFlight: 0, settled: 1 });

    // The editor goes away: a command whose connect is refused never occupied anything.
    stopServer();
    stopServer = undefined;
    expect((await conn.sendCommand("editor_python_run", { source: "x" })).status).toBe("error");
    expect(conn.occupancy()).toEqual({ inFlight: 0, settled: 1 });
  });
});
