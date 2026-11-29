/**
 * MCP session liveness — "is the client behind this session id still there?"
 *
 * Streamable-HTTP has no persistent connection to lean on: a client that is
 * killed never sends the `DELETE /mcp` that closes its session, so the transport's
 * `onclose` never fires and anything keyed by that session (the PIE lease, a queue
 * slot) would stay held until its own backstop timer. This module records the two
 * signals the HTTP layer does see:
 *
 *   - **activity** — any request carrying the session id (`touchSession`), and
 *     every tool call from its start to its finish (`beginCall`), and
 *   - **the event stream** — the long-lived `GET /mcp` SSE stream most clients keep
 *     open for server notifications. Its socket closes the moment the client
 *     process dies (`streamOpened` / `streamClosed`).
 *
 * From those it classifies a session:
 *   - `connected` — an event stream is open: the client process is alive, however
 *                   long it has been quiet.
 *   - `gone`      — the session HAD an event stream, every stream has closed, and
 *                   nothing has been heard for `config.sessionGoneGraceMs` since
 *                   (a client that merely reconnects its stream is heard from).
 *   - `idle`      — neither: no stream is open, so only the time since the last
 *                   request is known. Consumers apply their own idle limit.
 *
 * State is in-memory and per-process. It holds no MCP or lease logic.
 */

import { config } from "../config.ts";

/** Injectable clock so tests can fast-forward without real waits. */
let clock: () => number = () => Date.now();
const now = () => clock();

interface SessionRecord {
  lastSeenAt: number;
  openStreams: number;
  hadStream: boolean;
  lastStreamClosedAt?: number;
  /** Tool calls this session has in flight right now (see {@link beginCall}). */
  inFlight: number;
}

const sessions = new Map<string, SessionRecord>();

function record(sessionId: string): SessionRecord {
  let rec = sessions.get(sessionId);
  if (!rec) {
    rec = { lastSeenAt: now(), openStreams: 0, hadStream: false, inFlight: 0 };
    sessions.set(sessionId, rec);
  }
  return rec;
}

/**
 * The id every sessionless client shares. Such clients cannot be told apart, so
 * they coordinate (and are kept alive) as one.
 */
export const ANONYMOUS_SESSION = "_anonymous";

/** A request (or tool call) arrived for this session (sessionless → anonymous). */
export function touchSession(sessionId: string | undefined): void {
  record(sessionId || ANONYMOUS_SESSION).lastSeenAt = now();
}

/**
 * A tool call started for this session. Returns the function to call when it has
 * finished. While any call is in flight the session counts as active (idle_ms 0),
 * so a single long-running call — a recording, a build, a long-poll — is never
 * mistaken for silence; the finish is itself activity.
 */
export function beginCall(sessionId: string | undefined): () => void {
  const id = sessionId || ANONYMOUS_SESSION;
  const rec = record(id);
  rec.lastSeenAt = now();
  rec.inFlight += 1;
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    // The record may have been dropped (session closed) while the call ran.
    const live = sessions.get(id);
    if (!live) return;
    live.inFlight = Math.max(0, live.inFlight - 1);
    live.lastSeenAt = now();
  };
}

/** The session opened a long-lived event stream (`GET /mcp`). */
export function streamOpened(sessionId: string): void {
  const rec = record(sessionId);
  rec.lastSeenAt = now();
  rec.openStreams += 1;
  rec.hadStream = true;
}

/** One of the session's event streams closed (client went away, or reconnecting). */
export function streamClosed(sessionId: string): void {
  const rec = sessions.get(sessionId);
  if (!rec) return;
  rec.openStreams = Math.max(0, rec.openStreams - 1);
  rec.lastStreamClosedAt = now();
}

/** The session was closed cleanly — drop its record. */
export function forgetSession(sessionId: string): void {
  sessions.delete(sessionId);
}

export type SessionState = "connected" | "idle" | "gone";

export interface SessionLiveness {
  state: SessionState;
  /**
   * Milliseconds since the session was last heard from (0 for an unknown session,
   * and 0 while one of its tool calls is still in flight).
   */
  idle_ms: number;
  open_streams: number;
  /** False for an id this module has never seen (or has forgotten). */
  known: boolean;
}

/** Classify a session. An id never seen here is `idle` with idle_ms 0. */
export function sessionLiveness(sessionId: string): SessionLiveness {
  const rec = sessions.get(sessionId);
  if (!rec) return { state: "idle", idle_ms: 0, open_streams: 0, known: false };
  const t = now();
  const busy = rec.inFlight > 0;
  const idle_ms = busy ? 0 : Math.max(0, t - rec.lastSeenAt);
  if (rec.openStreams > 0) {
    return { state: "connected", idle_ms, open_streams: rec.openStreams, known: true };
  }
  if (!busy && rec.hadStream && rec.lastStreamClosedAt !== undefined) {
    const quietSince = Math.max(rec.lastStreamClosedAt, rec.lastSeenAt);
    if (t - quietSince > config.sessionGoneGraceMs) {
      return { state: "gone", idle_ms, open_streams: 0, known: true };
    }
  }
  return { state: "idle", idle_ms, open_streams: 0, known: true };
}

// ── test hooks (not used in production) ─────────────────────────────────────
export const __test = {
  setClock(fn: () => number) {
    clock = fn;
  },
  resetClock() {
    clock = () => Date.now();
  },
  reset() {
    sessions.clear();
  },
};
