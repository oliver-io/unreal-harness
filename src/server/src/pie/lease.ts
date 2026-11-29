/**
 * PIE lease — single-editor coordination across many agents.
 *
 * Multiple agents (each its own MCP session) share ONE editor and ONE PIE world.
 * Concurrent PIE is unsupported by the engine, so a slow/forgetful agent stalls
 * everyone else. This module is the data layer that serializes access: a single
 * lease (the "lock") plus a FIFO queue of waiters, keyed by MCP `sessionId`.
 *
 * Contract:
 *   - Exactly one **holder** at a time. Others **queue** in arrival order.
 *   - Identity is the MCP `sessionId`. When a session disconnects, its lease is
 *     released / its queue slot removed ({@link onSessionClosed}); a reconnect is
 *     a NEW session → back of the line (FIFO).
 *   - **One expiry rule: silence.** A holder keeps the lease for as long as its
 *     session is ACTIVE — every request and every tool call it makes (and any tool
 *     call still in flight) is activity, recorded by `session/liveness.ts`. There
 *     is no wall-clock limit on how long a lease may be held. The holder loses it
 *     only when it has been silent ({@link holderExpiry}):
 *       · its event stream dropped and nothing was heard for
 *         `config.sessionGoneGraceMs`                       → `session_gone`
 *       · it has no event stream and made no request for
 *         `config.pieHolderIdleMs`                          → `session_idle`
 *       · its event stream is open (the client process is alive) but it made no
 *         request for `config.pieLeaseTtlMs` (default 10 min) → `expired`
 *     A queued session that stops re-calling `pie_start` is dropped the same way,
 *     so a dead waiter at the front cannot block the line.
 *   - A holder that lost the lease that way is marked **evicted**. If somebody else
 *     took the lease since, its next `pie_stop` is told so (it must NOT stop the
 *     new holder's PIE). If nobody did, the PIE session is still the one it
 *     started, and its `pie_stop` is honoured ({@link release} → `reclaimed`).
 *   - {@link forceRelease} is the explicit override (`pie_lease_release force:true`):
 *     it evicts whoever holds the lease and reports who that was.
 *   - State is in-memory ONLY. A server restart wipes the lease + queue and
 *     everyone re-queues from scratch — exactly the intended reset behaviour.
 *
 * This file holds NO bridge/editor logic: it answers "who may use PIE right now",
 * nothing more. The pie domain handler reconciles the live editor (stop a stale
 * PIE before a promoted agent starts) on top of the verdicts here.
 */

import { config } from "../config.ts";
import { log } from "../log.ts";
import {
  sessionLiveness,
  touchSession,
  __test as livenessTest,
  type SessionState,
} from "../session/liveness.ts";

/** Injectable clock so tests can fast-forward past the TTL without real waits. */
let clock: () => number = () => Date.now();
const now = () => clock();

interface Holder {
  sessionId: string;
  label: string;
  acquiredAt: number;
  /**
   * Last time the lease itself was claimed or re-affirmed (`pie_start`). Activity
   * is the later of this and the session's last request — see {@link holderExpiry}.
   */
  affirmedAt: number;
  /** The editor's PIE session id returned by the `pie_start` this holder issued. */
  pieSessionId?: string;
  /**
   * When the handler confirmed it issued `pie_start` for THIS holder (after any
   * stale-PIE takeover). Liveness is only evaluated once this is set — before it,
   * an observed "stopped"/"running" reflects the takeover/startup churn, not this
   * holder's session.
   */
  startedAt?: number;
  /** First time the editor was observed running PIE after {@link startedAt}. */
  confirmedRunningAt?: number;
  /** First time the editor was observed unreachable while this holder held it. */
  unreachableSince?: number;
}

interface Waiter {
  sessionId: string;
  label: string;
  enqueuedAt: number;
  /** Last time this session was seen waiting (an acquire call, or its long-poll). */
  lastPolledAt: number;
}

/** Why a holder lost the lease without calling pie_stop — drives the reply. */
export type EvictReason =
  | "expired" // event stream open, but no request for config.pieLeaseTtlMs
  | "pie_ended" // PIE was confirmed up, then stopped/crashed
  | "pie_failed_start" // PIE never came up within the startup grace
  | "editor_down" // editor became unreachable past the down grace
  | "session_gone" // the holder's client dropped its event stream and went silent
  | "session_idle" // no event stream and no request for config.pieHolderIdleMs
  | "force_released"; // another session took it with pie_lease_release force:true

/**
 * What the editor reports about PIE, fed to {@link noteLiveness}. `busy` = the
 * editor answered `mcp_status` but its game thread is still running a command whose
 * caller was answered with a timeout (mcp_status.game_thread_command.abandoned), so
 * PIE's state cannot be read right now: the editor is alive, nothing is concluded.
 */
export type LivenessState = "running" | "stopped" | "unreachable" | "busy";

// ── module-level singleton state (shared by every session in this process) ──
let holder: Holder | null = null;
const queue: Waiter[] = [];
interface EvictRecord {
  at: number;
  reason: EvictReason;
  /** The PIE session the evicted holder had started (if the editor reported one). */
  pieSessionId?: string;
  /** True once another session has claimed the lease since this eviction. */
  superseded: boolean;
}
/** sessionId → why/when its lease was reaped (for the "you were evicted" reply). */
const evicted = new Map<string, EvictRecord>();
/** Wake callbacks for in-flight long-polling acquires; fired on any state change. */
const wakeups = new Set<() => void>();

// ── public projections ──────────────────────────────────────────────────

export interface PublicHolder {
  session_id: string;
  label: string;
  acquired_at: number;
  /**
   * When the lease would lapse if the holder made no further request — it moves
   * forward with every request the holder makes (`last activity + idle_limit_ms`).
   */
  expires_at: number;
  held_ms: number;
  expires_in_ms: number;
  /** Milliseconds since the holder's session was last heard from (any request). */
  idle_ms: number;
  /** How long the holder may stay silent before the lease lapses (see expires_at). */
  idle_limit_ms: number;
  /** `connected` (event stream open) | `idle` (no stream; see idle_ms) | `gone`. */
  session_state: SessionState;
}

export interface QueueEntryView {
  session_id: string;
  label: string;
  enqueued_at: number;
  position: number;
}

export interface LeaseSnapshot {
  holder: PublicHolder | null;
  queue: QueueEntryView[];
  queue_length: number;
  lease_ttl_ms: number;
  /** This caller's 1-based queue position, or null if not waiting. */
  your_position: number | null;
  /** True if this caller currently holds the lease. */
  you_hold: boolean;
}

export type AcquireOutcome = "acquired" | "already_held" | "waiting" | "aborted";

export interface AcquireResult {
  outcome: AcquireOutcome;
  /**
   * True when this call NEWLY took the lease — the handler must reconcile the
   * editor (stop any stale PIE) and start a fresh PIE. False for `already_held`
   * (no-op), `waiting`, and `aborted`.
   */
  fresh: boolean;
  position: number | null;
  holder: PublicHolder | null;
  queue_length: number;
  lease_ttl_ms: number;
}

export type ReleaseOutcome = "released" | "not_holder" | "evicted" | "reclaimed";

export interface ReleaseResult {
  outcome: ReleaseOutcome;
  holder: PublicHolder | null;
  /** Why the caller lost the lease, when `outcome` is `evicted` or `reclaimed`. */
  reason?: EvictReason;
  /**
   * The editor PIE session id the caller's `pie_start` returned, when known
   * (`released` and `reclaimed`). A `reclaimed` stop is pinned to it so it can only
   * ever stop the session the caller itself started.
   */
  pieSessionId?: string;
}

// ── internals ─────────────────────────────────────────────────────────────

/**
 * THE expiry rule (the only one): how long the holder has been silent, how long it
 * may be, and what losing the lease that way is called. Activity is the later of
 * the last `pie_start` and the session's last request; a tool call still in
 * flight counts as activity right now.
 */
function holderExpiry(h: Holder): {
  lastActiveAt: number;
  idleMs: number;
  limitMs: number;
  state: SessionState;
  /** Set when the holder should lose the lease right now. */
  verdict: EvictReason | null;
} {
  const t = now();
  const live = sessionLiveness(h.sessionId);
  // An id liveness has never seen reports idle_ms 0; fall back to the lease's own stamp.
  const lastActiveAt = live.known ? Math.max(h.affirmedAt, t - live.idle_ms) : h.affirmedAt;
  const idleMs = Math.max(0, t - lastActiveAt);
  const ttl = config.pieLeaseTtlMs;
  // No open event stream → only the request clock is known, so the shorter limit
  // applies. An open stream proves the client process is alive → the longer one.
  const noStreamLimit =
    config.pieHolderIdleMs > 0 ? Math.min(config.pieHolderIdleMs, ttl) : ttl;
  const limitMs = live.state === "connected" ? ttl : noStreamLimit;
  let verdict: EvictReason | null = null;
  if (live.state === "gone") verdict = "session_gone";
  else if (idleMs > limitMs) {
    verdict = live.state === "idle" && limitMs < ttl ? "session_idle" : "expired";
  }
  return { lastActiveAt, idleMs, limitMs, state: live.state, verdict };
}

function publicHolder(): PublicHolder | null {
  if (!holder) return null;
  const t = now();
  const exp = holderExpiry(holder);
  return {
    session_id: holder.sessionId,
    label: holder.label,
    acquired_at: holder.acquiredAt,
    expires_at: exp.lastActiveAt + exp.limitMs,
    held_ms: t - holder.acquiredAt,
    expires_in_ms: exp.lastActiveAt + exp.limitMs - t,
    idle_ms: exp.idleMs,
    idle_limit_ms: exp.limitMs,
    session_state: exp.state,
  };
}

function notify(): void {
  for (const wake of [...wakeups]) wake();
}

/** Release the current holder, recording why, and wake any waiters. */
function evictHolder(reason: EvictReason): { released: true; reason: EvictReason } {
  const h = holder!;
  evicted.set(h.sessionId, {
    at: now(),
    reason,
    pieSessionId: h.pieSessionId,
    superseded: false,
  });
  log.warn(
    `PIE lease released for session ${short(h.sessionId)} (${h.label}): ${reason} ` +
      `(held ${Math.round((now() - h.acquiredAt) / 1000)}s)`,
  );
  holder = null;
  notify();
  return { released: true, reason };
}

/**
 * Drop a holder that has gone silent (see {@link holderExpiry} — an active holder
 * is never dropped here), drop waiters that stopped polling, and prune stale
 * evicted records.
 */
function reapExpired(): void {
  if (holder) {
    const why = holderExpiry(holder).verdict;
    if (why) evictHolder(why);
  }
  // A waiter that is gone, or that stopped re-calling pie_start, must not keep its
  // slot: claims are strictly front-of-queue, so one silent waiter blocks the rest.
  let dropped = false;
  for (let i = queue.length - 1; i >= 0; i--) {
    const w = queue[i]!;
    const silent = now() - w.lastPolledAt > config.pieWaiterIdleMs;
    if (silent || sessionLiveness(w.sessionId).state === "gone") {
      log.warn(
        `PIE queue slot dropped for session ${short(w.sessionId)} (${w.label}): ` +
          (silent ? "stopped polling" : "session gone"),
      );
      queue.splice(i, 1);
      dropped = true;
    }
  }
  if (dropped) notify();
  // Bound the evicted map: forget records older than one TTL window.
  const cutoff = now() - config.pieLeaseTtlMs;
  for (const [sid, rec] of evicted) if (rec.at < cutoff) evicted.delete(sid);
}

function removeFromQueue(sessionId: string): boolean {
  const i = queue.findIndex((w) => w.sessionId === sessionId);
  if (i === -1) return false;
  queue.splice(i, 1);
  return true;
}

function positionOf(sessionId: string): number | null {
  const i = queue.findIndex((w) => w.sessionId === sessionId);
  return i === -1 ? null : i + 1;
}

function enqueue(sessionId: string, label: string): void {
  // Dedupe: a re-call from an already-queued session KEEPS its place (FIFO is by
  // first arrival, not by retry). Only refresh the human label.
  const existing = queue.find((w) => w.sessionId === sessionId);
  if (existing) {
    existing.label = label;
    existing.lastPolledAt = now();
    return;
  }
  queue.push({ sessionId, label, enqueuedAt: now(), lastPolledAt: now() });
}

/** Record that a queued session is still actively waiting (its long-poll is live). */
function markPolling(sessionId: string): void {
  const w = queue.find((x) => x.sessionId === sessionId);
  if (w) w.lastPolledAt = now();
}

/** Claim the lease for `sessionId` iff it is free and the caller is at the front. */
function tryClaim(sessionId: string, label: string): boolean {
  reapExpired();
  if (holder) return false;
  if (queue.length > 0 && queue[0]!.sessionId !== sessionId) return false;
  removeFromQueue(sessionId);
  evicted.delete(sessionId);
  // Whoever lost the lease earlier no longer owns the editor's PIE: the new holder
  // stops any stale session and starts its own.
  for (const rec of evicted.values()) rec.superseded = true;
  holder = {
    sessionId,
    label,
    acquiredAt: now(),
    affirmedAt: now(),
  };
  notify();
  return true;
}

/** Resolve on the next state change, after `maxMs`, or when `signal` aborts. */
function waitForChange(maxMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    // Cap each wait at 1s so the loop re-checks TTL expiry even with no event.
    const wait = Math.max(0, Math.min(maxMs, 1000));
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      wakeups.delete(finish);
      resolve();
    };
    const timer = setTimeout(finish, wait);
    signal?.addEventListener("abort", finish, { once: true });
    wakeups.add(finish);
  });
}

const short = (sid: string) => sid.slice(0, 8);

// ── public API ──────────────────────────────────────────────────────────

/**
 * Acquire the PIE lease for `sessionId`, long-polling up to `capMs`.
 *
 *   - free / caller at front  → `acquired` (fresh: true) — handler starts PIE.
 *   - caller already holds it  → `already_held` (fresh: false) — counts as activity.
 *   - held by another, cap hit → `waiting` — caller re-calls to keep its slot.
 *   - request aborted/closed   → `aborted` — slot removed.
 */
export async function acquire(
  sessionId: string,
  label: string,
  signal: AbortSignal | undefined,
  capMs: number,
): Promise<AcquireResult> {
  touchSession(sessionId); // asking for the lease is itself proof of life
  reapExpired();

  // Already the holder: re-affirm (a no-op re-call; like any request, it is activity).
  if (holder?.sessionId === sessionId) {
    holder.affirmedAt = now();
    holder.label = label;
    return result("already_held", false);
  }

  // Fast path: nothing held and nobody waiting → take it outright.
  if (!holder && queue.length === 0 && tryClaim(sessionId, label)) {
    return result("acquired", true);
  }

  enqueue(sessionId, label);
  const deadline = now() + capMs;

  for (;;) {
    if (signal?.aborted) {
      removeFromQueue(sessionId);
      notify();
      return result("aborted", false);
    }
    // Still here and waiting: keep this slot (and this session) fresh while the
    // long-poll runs, so reapExpired() only ever drops a waiter that went silent.
    markPolling(sessionId);
    touchSession(sessionId);
    if (tryClaim(sessionId, label)) return result("acquired", true);

    const remaining = deadline - now();
    if (remaining <= 0) return result("waiting", false);
    await waitForChange(remaining, signal);
  }

  function result(outcome: AcquireOutcome, fresh: boolean): AcquireResult {
    return {
      outcome,
      fresh,
      position: positionOf(sessionId),
      holder: publicHolder(),
      queue_length: queue.length,
      lease_ttl_ms: config.pieLeaseTtlMs,
    };
  }
}

/**
 * Release the lease held by `sessionId` and promote the next waiter.
 *   - `released`   — caller was the holder (handler stops PIE).
 *   - `reclaimed`  — caller had lost the lease by going silent (expired /
 *                    session_idle / session_gone), but NOBODY has taken the lease
 *                    since and it is free now: the editor's PIE, if any, is still
 *                    the one the caller started, so the handler stops it — pinned
 *                    to `pieSessionId`, which the editor refuses if it does not
 *                    match the running session.
 *   - `evicted`    — caller lost the lease and another session took it since (or
 *                    it was force-released); it must NOT stop PIE.
 *   - `not_holder` — caller never held the lease.
 */
export function release(sessionId: string): ReleaseResult {
  // The caller is asking about its own lease — that is activity, and it must be
  // counted BEFORE the reap so a holder is never expired by its own pie_stop.
  touchSession(sessionId);
  reapExpired();
  if (holder?.sessionId === sessionId) {
    log.info(`PIE lease released by session ${short(sessionId)}`);
    const pieSessionId = holder.pieSessionId;
    holder = null;
    notify();
    return { outcome: "released", holder: publicHolder(), pieSessionId };
  }
  const evictRec = evicted.get(sessionId);
  if (evictRec) {
    evicted.delete(sessionId);
    // Only a lease lost to SILENCE qualifies: with pie_ended / pie_failed_start /
    // editor_down the session it started is known to be gone, and force_released
    // was somebody's explicit decision.
    const lapsed =
      evictRec.reason === "expired" ||
      evictRec.reason === "session_idle" ||
      evictRec.reason === "session_gone";
    const stillTheirs = !holder && !evictRec.superseded && lapsed;
    if (stillTheirs) {
      log.info(
        `PIE stop honoured for session ${short(sessionId)} after its lease lapsed ` +
          `(${evictRec.reason}); nobody had taken the lease since`,
      );
    }
    return {
      outcome: stillTheirs ? "reclaimed" : "evicted",
      holder: publicHolder(),
      reason: evictRec.reason,
      pieSessionId: evictRec.pieSessionId,
    };
  }
  return { outcome: "not_holder", holder: publicHolder() };
}

export interface ForceReleaseResult {
  /** True when a lease was actually taken away from someone. */
  released: boolean;
  /** Who held it at the moment of the call (null = it was already free). */
  previous: PublicHolder | null;
}

/**
 * Take the lease away from whoever holds it, regardless of who is asking — the
 * explicit override behind `pie_lease_release force:true`. The evicted holder is
 * recorded as `force_released`, so if it is in fact still alive its next
 * `pie_stop` is told it lost the lease and does NOT stop the next holder's PIE.
 * Never touches the editor: stopping the orphaned PIE is the caller's decision.
 */
export function forceRelease(bySessionId: string): ForceReleaseResult {
  reapExpired();
  const previous = publicHolder();
  if (!holder) return { released: false, previous: null };
  log.warn(
    `PIE lease force-released by session ${short(bySessionId)} ` +
      `(was held by ${short(holder.sessionId)} — ${holder.label})`,
  );
  if (holder.sessionId === bySessionId) {
    holder = null; // releasing your own lease is an ordinary release
    notify();
  } else {
    evictHolder("force_released");
  }
  return { released: true, previous };
}

/**
 * The handler confirms it has issued `pie_start` for the current holder (after any
 * stale-PIE takeover). Starts the liveness clock — before this, an observed PIE
 * state belongs to the takeover/startup churn, not this holder. `pieSessionId` is
 * the editor's id for the session just started (when it reported one): a late
 * stop by this holder is pinned to it.
 */
export function markStarted(sessionId: string, pieSessionId?: string): void {
  if (holder?.sessionId !== sessionId) return;
  holder.startedAt ??= now();
  if (pieSessionId) holder.pieSessionId = pieSessionId;
}

/** Is the lease currently held? (Drives whether the reconciler needs to poll.) */
export function isLeaseHeld(): boolean {
  reapExpired();
  return holder !== null;
}

/**
 * Reconcile the lease against what the editor actually reports — the keep-alive.
 * Releases the holder early (well before the TTL) when its PIE session is gone:
 *   - confirmed running, then stopped  → `pie_ended` (crash / manual stop)
 *   - never came up within startup grace → `pie_failed_start`
 *   - editor unreachable past down grace → `editor_down`
 * A holder that is genuinely still running keeps the lease for as long as its
 * session stays active (silence is the only other way to lose it).
 */
export function noteLiveness(state: LivenessState): {
  released: boolean;
  reason?: EvictReason;
} {
  reapExpired();
  if (!holder) return { released: false };
  const t = now();

  if (state === "unreachable") {
    holder.unreachableSince ??= t;
    if (t - holder.unreachableSince > config.pieEditorDownGraceMs) {
      return evictHolder("editor_down");
    }
    return { released: false };
  }

  holder.unreachableSince = undefined; // reachable again — reset the down clock

  // Alive, but its game thread is tied up in a long command: PIE cannot be asked.
  // That is neither "editor down" nor "PIE ended" — keep the lease, conclude nothing.
  if (state === "busy") return { released: false };

  // Until the handler has actually started PIE for this holder, ignore PIE state
  // (a stale session is being torn down / our session is still booting).
  if (holder.startedAt == null) return { released: false };

  if (state === "running") {
    holder.confirmedRunningAt ??= t;
    return { released: false };
  }

  // state === "stopped"
  if (holder.confirmedRunningAt != null) return evictHolder("pie_ended");
  if (t - holder.startedAt > config.pieStartupGraceMs) {
    return evictHolder("pie_failed_start");
  }
  return { released: false }; // still within the startup grace
}

/** Was this session reaped/evicted while it thought it held the lease? */
export function wasEvicted(sessionId: string): boolean {
  reapExpired();
  return evicted.has(sessionId);
}

/**
 * A session's transport closed. Release its lease and/or drop its queue slot so a
 * disconnected agent never wedges the lease, and a reconnect re-queues at the back.
 */
export function onSessionClosed(sessionId: string): void {
  let changed = false;
  if (holder?.sessionId === sessionId) {
    log.info(`PIE holder session ${short(sessionId)} disconnected; releasing lease`);
    holder = null;
    changed = true;
  }
  if (removeFromQueue(sessionId)) changed = true;
  evicted.delete(sessionId);
  if (changed) notify();
}

/** Read-only view for diagnostics (folded into pie_get_state). */
export function snapshot(sessionId?: string): LeaseSnapshot {
  reapExpired();
  return {
    holder: publicHolder(),
    queue: queue.map((w, i) => ({
      session_id: w.sessionId,
      label: w.label,
      enqueued_at: w.enqueuedAt,
      position: i + 1,
    })),
    queue_length: queue.length,
    lease_ttl_ms: config.pieLeaseTtlMs,
    your_position: sessionId ? positionOf(sessionId) : null,
    you_hold: !!sessionId && holder?.sessionId === sessionId,
  };
}

// ── test hooks (not used in production) ─────────────────────────────────────
export const __test = {
  // The lease and session liveness share one notion of time: a test that
  // fast-forwards the lease clock fast-forwards the heartbeat with it.
  setClock(fn: () => number) {
    clock = fn;
    livenessTest.setClock(fn);
  },
  resetClock() {
    clock = () => Date.now();
    livenessTest.resetClock();
  },
  reset() {
    holder = null;
    queue.length = 0;
    evicted.clear();
    wakeups.clear();
    livenessTest.reset();
  },
};
