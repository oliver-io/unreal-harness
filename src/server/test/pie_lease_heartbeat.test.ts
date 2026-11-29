/**
 * The PIE lease's heartbeat and its explicit override.
 *
 * The defect class this guards against: a client that is KILLED never closes its
 * MCP session (no `DELETE /mcp`), so its lease stayed held until the 10-minute TTL
 * — and a queued session that simply stopped re-calling `pie_start` kept its slot
 * forever, blocking everyone behind it (claims are strictly front-of-queue).
 *
 * Arrange: an injected clock shared by the lease and session-liveness modules, and
 * the liveness signals the HTTP layer would produce (`touchSession`,
 * `streamOpened`/`streamClosed`). No editor, no sockets, no real waits.
 * Observe: the lease's own read surface (`snapshot`, `release`, `acquire`) and, for
 * the tool, the envelope `pie_lease_release` / `pie_stop` return.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { config } from "../src/config.ts";
import {
  acquire,
  forceRelease,
  isLeaseHeld,
  markStarted,
  release,
  snapshot,
  __test,
} from "../src/pie/lease.ts";
import {
  ANONYMOUS_SESSION,
  beginCall,
  sessionLiveness,
  streamClosed,
  streamOpened,
  touchSession,
} from "../src/session/liveness.ts";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { covers } from "./harness/coverage.ts";

let t = 5_000_000;
const fresh = new AbortController().signal;

beforeEach(() => {
  __test.reset(); // also clears session liveness
  t = 5_000_000;
  __test.setClock(() => t); // one clock for the lease AND the heartbeat
});
afterAll(() => __test.resetClock());

const GONE = config.sessionGoneGraceMs;
const HOLDER_IDLE = config.pieHolderIdleMs;
const WAITER_IDLE = config.pieWaiterIdleMs;

describe("session liveness classification", () => {
  test("an open event stream is 'connected' however long the session is quiet", () => {
    streamOpened("A");
    t += 60 * 60 * 1000;
    expect(sessionLiveness("A").state).toBe("connected");
  });

  test("a session whose stream closed and that stays silent becomes 'gone' after the grace", () => {
    streamOpened("A");
    streamClosed("A");
    t += GONE - 1;
    expect(sessionLiveness("A").state).toBe("idle");
    t += 2;
    expect(sessionLiveness("A").state).toBe("gone");
  });

  test("any request after the stream closed keeps the session alive (a reconnecting client)", () => {
    streamOpened("A");
    streamClosed("A");
    t += GONE - 1;
    touchSession("A");
    t += GONE - 1;
    expect(sessionLiveness("A").state).toBe("idle");
  });

  test("a session that never had a stream is only ever 'idle' (its idle time is what is known)", () => {
    touchSession("A");
    t += 10 * GONE;
    const live = sessionLiveness("A");
    expect(live.state).toBe("idle");
    expect(live.idle_ms).toBe(10 * GONE);
  });

  test("a sessionless client is tracked under the shared anonymous id", () => {
    touchSession(undefined);
    t += 1234;
    expect(sessionLiveness(ANONYMOUS_SESSION).idle_ms).toBe(1234);
  });
});

describe("a dead holder's lease is reclaimed without waiting for the TTL", () => {
  test("holder's event stream drops and it goes silent → evicted as session_gone", async () => {
    streamOpened("A");
    await acquire("A", "agentA", fresh, 0);
    streamClosed("A"); // the client process was killed
    t += GONE + 1;
    expect(GONE + 1).toBeLessThan(config.pieLeaseTtlMs); // well before the TTL backstop

    const rb = await acquire("B", "agentB", fresh, 0);
    expect(rb.outcome).toBe("acquired");
    expect(rb.holder?.session_id).toBe("B");
    // If A is in fact alive, its pie_stop learns why it lost the lease.
    expect(release("A")).toMatchObject({ outcome: "evicted", reason: "session_gone" });
  });

  test("a holder with NO event stream is reclaimed after the idle limit → session_idle", async () => {
    await acquire("A", "agentA", fresh, 0);
    t += HOLDER_IDLE + 1;
    expect(snapshot("B").holder).toBeNull();
    // Nobody took the lease since: A's own stop is still honoured (see below).
    expect(release("A")).toMatchObject({ outcome: "reclaimed", reason: "session_idle" });
  });

  test("any tool call by the holder resets the idle clock", async () => {
    await acquire("A", "agentA", fresh, 0);
    t += HOLDER_IDLE - 1;
    touchSession("A"); // what server.ts does on every tool call
    t += HOLDER_IDLE - 1;
    expect(snapshot("A").you_hold).toBe(true);
  });

  test("a holder with an OPEN event stream is never idled out", async () => {
    streamOpened("A");
    await acquire("A", "agentA", fresh, 0);
    t += HOLDER_IDLE * 1.5; // quiet for longer than the idle limit, but still under the TTL
    expect(snapshot("A").you_hold).toBe(true);
    expect(snapshot("A").holder?.session_state).toBe("connected");
  });

  test("the lease view reports the holder's idle time and session state", async () => {
    await acquire("A", "agentA", fresh, 0);
    t += 7000;
    const holder = snapshot("B").holder!;
    expect(holder.idle_ms).toBe(7000);
    expect(holder.session_state).toBe("idle");
  });
});

// The defect: the lease carried a fixed `acquiredAt + 10 min` expiry next to the
// heartbeat, so a holder calling tools every 1.5 s still lost it 10 minutes after
// pie_start. There is one rule now — silence — and activity always defers it.
describe("an ACTIVE holder never loses the lease, however long it holds it", () => {
  const TTL = config.pieLeaseTtlMs;

  test("a holder calling a tool every 1.5 s keeps the lease far past the old 10-minute TTL (no event stream)", async () => {
    await acquire("A", "agentA", fresh, 0);
    await acquire("B", "agentB", fresh, 0); // someone is waiting the whole time
    for (let elapsed = 0; elapsed < 3 * TTL; elapsed += 1500) {
      t += 1500;
      touchSession("A"); // server.ts: every tool call
      await acquire("B", "agentB", fresh, 0); // the waiter keeps polling (and reaping)
    }
    expect(snapshot("A").you_hold).toBe(true);
    expect(snapshot("A").holder?.held_ms).toBeGreaterThan(2 * TTL);
    expect(release("A").outcome).toBe("released"); // its pie_stop is an ordinary release
  });

  test("same with an open event stream", async () => {
    streamOpened("A");
    await acquire("A", "agentA", fresh, 0);
    for (let elapsed = 0; elapsed < 3 * TTL; elapsed += 60_000) {
      t += 60_000;
      touchSession("A");
      expect(isLeaseHeld()).toBe(true); // what the reconciler asks every 5 s
    }
    expect(release("A").outcome).toBe("released");
  });

  test("expires_at slides with the holder's last request", async () => {
    streamOpened("A");
    await acquire("A", "agentA", fresh, 0);
    t += TTL - 5;
    touchSession("A");
    const holder = snapshot("B").holder!;
    expect(holder.expires_at).toBe(t + TTL);
    expect(holder.expires_in_ms).toBe(TTL);
  });

  test("a tool call still IN FLIGHT is activity for its whole duration", async () => {
    await acquire("A", "agentA", fresh, 0);
    const done = beginCall("A"); // e.g. a long recording / build / long-poll
    t += 4 * TTL;
    expect(snapshot("B").holder?.session_id).toBe("A");
    expect(snapshot("B").holder?.idle_ms).toBe(0);
    done(); // finishing is activity too: the silence clock starts here
    t += HOLDER_IDLE - 1;
    expect(snapshot("A").you_hold).toBe(true);
    t += 2;
    expect(snapshot("A").you_hold).toBe(false);
  });

  test("a CONNECTED holder that goes completely silent lapses after the TTL → expired", async () => {
    streamOpened("A");
    await acquire("A", "agentA", fresh, 0);
    await acquire("B", "agentB", fresh, 0);
    t += TTL + 1;
    expect((await acquire("B", "agentB", fresh, 0)).outcome).toBe("acquired");
    expect(release("A")).toMatchObject({ outcome: "evicted", reason: "expired" });
  });

  test("the holder's own release is never expired by the call that makes it", async () => {
    await acquire("A", "agentA", fresh, 0);
    t += 5 * TTL; // silent — but nobody looked at the lease in the meantime
    expect(release("A").outcome).toBe("released");
  });
});

describe("a lapsed holder's own stop", () => {
  test("lapsed, nobody took the lease since → reclaimed, carrying the PIE session it started", async () => {
    await acquire("A", "agentA", fresh, 0);
    markStarted("A", "pie-session-1");
    t += HOLDER_IDLE + 1;
    expect(isLeaseHeld()).toBe(false); // reaped
    expect(release("A")).toMatchObject({
      outcome: "reclaimed",
      reason: "session_idle",
      pieSessionId: "pie-session-1",
    });
    // The record is consumed: a further call is an ordinary non-holder.
    expect(release("A").outcome).toBe("not_holder");
  });

  test("lapsed and another session took the lease (even if it released it again) → evicted", async () => {
    await acquire("A", "agentA", fresh, 0);
    t += HOLDER_IDLE + 1;
    expect((await acquire("B", "agentB", fresh, 0)).outcome).toBe("acquired");
    release("B"); // the lease is FREE again — but the PIE world is no longer A's
    expect(release("A")).toMatchObject({ outcome: "evicted", reason: "session_idle" });
  });

  test("a force-released holder is never reclaimed", async () => {
    await acquire("A", "agentA", fresh, 0);
    forceRelease("B");
    expect(release("A")).toMatchObject({ outcome: "evicted", reason: "force_released" });
  });
});

describe("a silent waiter cannot block the queue", () => {
  test("a waiter that stops re-calling pie_start is dropped; the next one is promoted", async () => {
    streamOpened("A"); // the holder stays healthy throughout
    await acquire("A", "agentA", fresh, 0);
    await acquire("B", "agentB", fresh, 0); // queue: [B]
    await acquire("C", "agentC", fresh, 0); // queue: [B, C]

    t += WAITER_IDLE - 1;
    await acquire("C", "agentC", fresh, 0); // C keeps polling; B has gone quiet
    t += 2; // B is now past the waiter idle limit, C is not
    expect(snapshot("C").your_position).toBe(1);
    expect(snapshot("B").your_position).toBeNull();

    release("A");
    expect((await acquire("C", "agentC", fresh, 0)).outcome).toBe("acquired");
  });

  test("a waiter whose session is gone is dropped", async () => {
    streamOpened("A");
    await acquire("A", "agentA", fresh, 0);
    streamOpened("B");
    await acquire("B", "agentB", fresh, 0);
    streamClosed("B");
    t += GONE + 1;
    expect(snapshot().queue_length).toBe(0);
  });
});

describe("forceRelease", () => {
  test("takes the lease from another session and reports who held it", async () => {
    await acquire("A", "agentA", fresh, 0);
    t += 3000;
    const forced = forceRelease("B");
    expect(forced.released).toBe(true);
    expect(forced.previous).toMatchObject({ session_id: "A", label: "agentA", held_ms: 3000 });
    expect(snapshot().holder).toBeNull();
    expect(release("A")).toMatchObject({ outcome: "evicted", reason: "force_released" });
  });

  test("on a free lease it is a no-op", () => {
    expect(forceRelease("B")).toEqual({ released: false, previous: null });
  });
});

// ── the tool ────────────────────────────────────────────────────────────────

const registry = buildRegistry();

function fakeConn() {
  const sent: string[] = [];
  const conn = {
    sendCommand: async (command: string): Promise<Envelope> => {
      sent.push(command);
      if (command === "pie_get_state") return { status: "success", result: { is_running: false } };
      return { status: "success", result: {} };
    },
  };
  return { conn, sent };
}

async function call(name: string, raw: Record<string, unknown>, sessionId: string, conn: unknown): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId } as unknown as ToolContext);
}

describe("pie_lease_release", () => {
  covers("pie_lease_release");
  test("a free lease: nothing to release, no editor traffic", async () => {
    const { conn, sent } = fakeConn();
    const env = await call("pie_lease_release", {}, "B", conn);
    expect(env.status).toBe("success");
    expect(env.result.released).toBe(false);
    expect(env.result.previous_holder).toBeNull();
    expect(sent).toEqual([]);
  });

  test("another session holds it: refused without force, and the holder is described", async () => {
    const { conn, sent } = fakeConn();
    await acquire("A", "agentA", fresh, 0);
    t += 9000;
    const env = await call("pie_lease_release", {}, "B", conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("pie_not_holder");
    expect(env.result.released).toBe(false);
    expect(env.result.previous_holder).toMatchObject({ session_id: "A", label: "agentA", idle_ms: 9000 });
    expect(snapshot("A").you_hold).toBe(true); // untouched
    expect(sent).toEqual([]);
  });

  test("force:true takes it, reports who held it, and stops the orphaned PIE", async () => {
    const { conn, sent } = fakeConn();
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_lease_release", { force: true }, "B", conn);
    expect(env.status).toBe("success");
    expect(env.result).toMatchObject({ released: true, forced: true, pie_stop: { stopped: true } });
    expect(env.result.previous_holder.session_id).toBe("A");
    expect(sent).toEqual(["pie_stop"]);
    expect(snapshot().holder).toBeNull();

    // The evicted holder, if alive, is told — and its pie_stop is NOT forwarded.
    const late = await call("pie_stop", {}, "A", conn);
    expect(late.error_code).toBe("pie_lease_lost");
    expect(late.error).toContain("pie_lease_release force:true");
    expect(sent).toEqual(["pie_stop"]); // still only the one from the release
  });

  test("stop_pie:false releases the lease without touching the editor", async () => {
    const { conn, sent } = fakeConn();
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_lease_release", { force: true, stop_pie: false }, "B", conn);
    expect(env.result.released).toBe(true);
    expect("pie_stop" in env.result).toBe(false);
    expect(sent).toEqual([]);
  });

  test("the holder releasing its own lease needs no force", async () => {
    const { conn } = fakeConn();
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_lease_release", {}, "A", conn);
    expect(env.result).toMatchObject({ released: true, forced: false });
    expect(snapshot().holder).toBeNull();
  });
});

/** A fake bridge that records every command with its params. */
function recordingConn(replies: Record<string, Envelope> = {}) {
  const sent: { command: string; params: Record<string, unknown> }[] = [];
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      sent.push({ command, params });
      return replies[command] ?? { status: "success", result: {} };
    },
  };
  return { conn, sent };
}

describe("pie_stop by a holder whose lease lapsed", () => {
  const startReply: Record<string, Envelope> = {
    pie_get_state: { status: "success", result: { is_running: false } },
    pie_start: { status: "success", result: { status: "starting", session_id: "PIE-1" } },
    pie_stop: { status: "success", result: { status: "stopping", session_id: "PIE-1" } },
  };

  test("still running tools 30 minutes after pie_start: the FIRST pie_stop is forwarded", async () => {
    const { conn, sent } = recordingConn(startReply);
    const started = await call("pie_start", {}, "A", conn);
    expect(started.result.pie_lease.state).toBe("started");
    for (let elapsed = 0; elapsed < 30 * 60_000; elapsed += 1500) {
      t += 1500;
      touchSession("A");
    }
    const stopped = await call("pie_stop", {}, "A", conn);
    expect(stopped.status).toBe("success");
    expect(stopped.result.pie_lease.state).toBe("released");
    expect("lease_lapsed" in stopped.result.pie_lease).toBe(false); // it never lapsed
    expect(sent.filter((s) => s.command === "pie_stop")).toHaveLength(1);
  });

  test("lapsed through silence, nobody else took it: the stop is forwarded, pinned to the session it started", async () => {
    const { conn, sent } = recordingConn(startReply);
    await call("pie_start", {}, "A", conn);
    t += HOLDER_IDLE + 1;
    expect(isLeaseHeld()).toBe(false); // the lease was reaped while A was silent

    const stopped = await call("pie_stop", {}, "A", conn);
    expect(stopped.status).toBe("success");
    expect(stopped.error_code).toBeUndefined();
    expect(stopped.result.pie_lease).toMatchObject({ state: "released", lease_lapsed: "session_idle" });
    expect(sent.at(-1)).toEqual({ command: "pie_stop", params: { session_id: "PIE-1" } });
  });

  test("lapsed and another agent started its own PIE: refused, nothing forwarded", async () => {
    const { conn, sent } = recordingConn(startReply);
    await call("pie_start", {}, "A", conn);
    t += HOLDER_IDLE + 1;
    await call("pie_start", { requester: "agentB" }, "B", conn);
    const before = sent.length;

    const stopped = await call("pie_stop", {}, "A", conn);
    expect(stopped.error_code).toBe("pie_lease_lost");
    expect(stopped.error).toContain("agentB");
    expect(sent.length).toBe(before); // B's session untouched
    expect(snapshot("B").you_hold).toBe(true);
  });

  test("a second client is told who holds the lease and how to take it over", async () => {
    const { conn, sent } = recordingConn(startReply);
    await call("pie_start", { requester: "runner-1" }, "A", conn);
    t += 4000;
    const before = sent.length;
    const stopped = await call("pie_stop", {}, "B", conn);
    expect(stopped.error_code).toBe("pie_not_holder");
    expect(stopped.error).toContain("runner-1");
    expect(stopped.error).toContain("pie_lease_release force:true");
    expect(stopped.result.pie_lease.holder).toMatchObject({ session_id: "A", idle_ms: 4000 });
    expect(sent.length).toBe(before);
  });
});

describe("pie_stop restore_editor_map", () => {
  /** pie_stop's reply (the stopped session's map record) + what pie_get_state reports afterwards. */
  function mapConn(stop: Record<string, unknown>, state: Record<string, unknown> = {}, protocol = 3) {
    return recordingConn({
      pie_stop: { status: "success", result: { status: "stopping", session_id: "PIE-1", ...stop } },
      pie_get_state: { status: "success", result: { is_running: false, ...state } },
      mcp_status: { status: "success", result: { ready: true, protocol } },
    });
  }
  const current = {
    editor_map_record: "current",
    editor_map_before_pie_start: "/Game/Maps/Main",
    editor_map_played: "/Game/Maps/Test",
  };

  test("reloads the map THIS session's pie_start displaced, once PIE has ended", async () => {
    const { conn, sent } = mapConn(current, { editor_map: "/Game/Maps/Test", editor_map_dirty: false });
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.status).toBe("success");
    expect(env.result.editor_map_restore).toEqual({
      restored: true,
      editor_map: "/Game/Maps/Main",
      previous_editor_map: "/Game/Maps/Test",
    });
    expect(sent.at(-1)).toEqual({ command: "level_load", params: { package_path: "/Game/Maps/Main" } });
  });

  test("a map recorded by an EARLIER session is never loaded (the stale-record defect)", async () => {
    // What a level-2 plugin did: pie_get_state kept reporting the map of a session
    // long gone. The stop result carries no record for the session just stopped.
    const { conn, sent } = mapConn(
      { editor_map_record: "none", editor_map_before_pie_start: "", editor_map_played: "" },
      { editor_map: "/Game/Maps/Test", editor_map_dirty: false, editor_map_before_pie_start: "/Game/Maps/Stale" },
    );
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.result.editor_map_restore.restored).toBe(false);
    expect(env.result.editor_map_restore.reason).toContain("not started by");
    expect(sent.some((s) => s.command === "level_load")).toBe(false);
  });

  test("a record that belongs to a different session is refused with a clear note", async () => {
    const { conn, sent } = mapConn({ editor_map_record: "other_session", editor_map_before_pie_start: "" });
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.result.editor_map_restore.restored).toBe(false);
    expect(env.result.editor_map_restore.reason).toContain("different PIE session");
    expect(sent.some((s) => s.command === "level_load")).toBe(false);
  });

  test("an older plugin (no per-session record) is skipped, not trusted", async () => {
    const { conn, sent } = mapConn(
      {}, // level-2 pie_stop result: no editor_map_record
      { editor_map: "/Game/Maps/Test", editor_map_before_pie_start: "/Game/Maps/Stale" },
      2,
    );
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.status).toBe("success"); // PIE was still stopped
    expect(env.result.editor_map_restore.restored).toBe(false);
    expect(env.result.editor_map_restore.reason).toContain("protocol 2");
    expect(sent.some((s) => s.command === "level_load")).toBe(false);
  });

  test("the session loaded no other map: nothing to restore", async () => {
    const { conn, sent } = mapConn({
      editor_map_record: "current",
      editor_map_before_pie_start: "/Game/Maps/Main",
      editor_map_played: "/Game/Maps/Main",
    });
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.result.editor_map_restore.restored).toBe(false);
    expect(sent.map((s) => s.command)).toEqual(["pie_stop"]);
  });

  test("never discards unsaved changes on the current map", async () => {
    const { conn, sent } = mapConn(current, { editor_map: "/Game/Maps/Test", editor_map_dirty: true });
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.result.editor_map_restore.restored).toBe(false);
    expect(env.result.editor_map_restore.reason).toContain("unsaved changes");
    expect(sent.some((s) => s.command === "level_load")).toBe(false);
  });

  test("never replaces a map somebody loaded since this session's pie_start", async () => {
    const { conn, sent } = mapConn(current, { editor_map: "/Game/Maps/Other", editor_map_dirty: false });
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.result.editor_map_restore.restored).toBe(false);
    expect(env.result.editor_map_restore.reason).toContain("/Game/Maps/Other");
    expect(sent.some((s) => s.command === "level_load")).toBe(false);
  });

  test("when pie_stop stopped nothing, the restore is skipped and says so", async () => {
    const { conn, sent } = recordingConn({
      pie_stop: { status: "error", error: "No PIE session in progress", error_code: "not_in_pie" },
    });
    const env = await call("pie_stop", { restore_editor_map: true }, "A", conn);
    expect(env.error_code).toBe("not_in_pie");
    expect(env.result.editor_map_restore.restored).toBe(false);
    expect(sent.map((s) => s.command)).toEqual(["pie_stop"]);
  });

  test("default (false) leaves the map alone and adds no field", async () => {
    const { conn, sent } = mapConn(current);
    await acquire("A", "agentA", fresh, 0);
    const env = await call("pie_stop", {}, "A", conn);
    expect("editor_map_restore" in env.result).toBe(false);
    expect(sent.map((s) => s.command)).toEqual(["pie_stop"]);
  });
});

// Server-side forwarding only (bridge tools are covered by the pytest @covers ledger).
describe("statetree transition ordering", () => {
  const base = { asset_path: "/Game/AI/ST_Test", state: "Root", trigger: "OnTick", target: "Succeeded" };

  test("statetree_transition_add forwards index to a plugin that understands it", async () => {
    const { conn, sent } = recordingConn({ mcp_status: { status: "success", result: { protocol: 3 } } });
    await call("statetree_transition_add", { ...base, index: 0 }, "A", conn);
    const add = sent.find((s) => s.command === "st_add_transition")!;
    expect(add.params.index).toBe(0);
  });

  test("without index nothing new is sent and the plugin level is not even asked", async () => {
    const { conn, sent } = recordingConn();
    await call("statetree_transition_add", base, "A", conn);
    expect(sent.map((s) => s.command)).toEqual(["st_add_transition"]);
    expect("index" in sent[0]!.params).toBe(false);
  });

  test("index is refused (feature_disabled) on a plugin that would silently append", async () => {
    const { conn, sent } = recordingConn({ mcp_status: { status: "success", result: { protocol: 2 } } });
    const env = await call("statetree_transition_add", { ...base, index: 0 }, "A", conn);
    expect(env.error_code).toBe("feature_disabled");
    expect(sent.some((s) => s.command === "st_add_transition")).toBe(false);
  });

  test("statetree_transition_move forwards to st_move_transition", async () => {
    const { conn, sent } = recordingConn();
    await call("statetree_transition_move", { asset_path: "/Game/AI/ST_Test", transition_id: "ABC", index: 2 }, "A", conn);
    expect(sent[0]!.command).toBe("st_move_transition");
    expect(sent[0]!.params).toMatchObject({ asset_path: "/Game/AI/ST_Test", transition_id: "ABC", index: 2 });
  });

  test("a negative or fractional index never reaches the editor", async () => {
    const { conn, sent } = recordingConn();
    const neg = await call("statetree_transition_move", { asset_path: "/Game/AI/ST_Test", transition_id: "ABC", index: -1 }, "A", conn);
    const frac = await call("statetree_transition_move", { asset_path: "/Game/AI/ST_Test", transition_id: "ABC", index: 1.5 }, "A", conn);
    expect(neg.error_code).toBe("invalid_params");
    expect(frac.error_code).toBe("invalid_params");
    expect(sent).toEqual([]);
  });
});
