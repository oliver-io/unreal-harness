/**
 * Plain-HTTP liveness surface, for an EXTERNAL local process (e.g. the
 * Portable backend) to poll editor state without an MCP session:
 *
 *   GET /status → neutral stream-source protocol:
 *                   { ready, phase, meta:{pieActive,liveCodingInProgress},
 *                     project, lastProbeAt, stream? }
 *                 plus LEGACY aliases (dual-emit for back-compat):
 *                   editorUp (=ready), pieActive, liveCodingInProgress.
 * Neutral consumers read `ready`/`meta`; the top-level editorUp/pieActive/
 * liveCodingInProgress are retained only until no legacy poller remains.
 * See mobile-vgit/docs/STREAM-SOURCE-PROTOCOL.md.
 *
 * `stream` ({active, viewerPort, streamers} — portable.dev#19 M2) is surfaced
 * only when the cached `mcp_status` reply carries the bridge's `stream` field
 * (a plugin build that predates it simply omits the key — every pre-existing
 * field is unchanged, so old pollers are unaffected).
 *
 * `blocked` ({reason, sinceMs, title?, text?, buttons?}) appears only while the
 * editor is ALIVE BUT BLOCKED — an engine modal dialog, or a bridge that accepts
 * connections but does not answer. That state is never reported as phase "down".
 *
 * `editor` ({pid, sinceMs}) says WHICH editor process the answer describes
 * (GAP-141): present whenever the plugin reports its process id and the editor
 * is not down. `sinceMs` = when this server first got an answer from that
 * process. An answer never describes a process that no longer exists: the cached
 * probe is dropped ("down", `lastProbeAt` = now) as soon as its process is gone,
 * so a poller that stopped and relaunched the editor is not told "interactive"
 * about the one it stopped.
 *
 * Read-only over the lifecycle watchdog's cached `mcp_status` probe
 * (`bridge/lifecycle.ts`) — it never probes the editor itself, so polling is
 * free and adds zero bridge traffic. Before the first watchdog probe (the
 * ~15s startup grace) it reports the zero-state (editorUp false,
 * lastProbeAt null) with HTTP 200 so pollers branch on fields, not errors.
 * Loopback-only like the rest of the listener; no auth by design.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { getEditorIdentity, getLastEditorStatus, type EnginePhase } from "../bridge/lifecycle.ts";

export interface StatusView {
  // ── neutral stream-source protocol (primary contract; see
  //    mobile-vgit/docs/STREAM-SOURCE-PROTOCOL.md) ──
  /** Neutral readiness flag — mirror of the legacy `editorUp`. */
  ready: boolean;
  /** Producer lifecycle phase. */
  phase: EnginePhase;
  /**
   * Opaque producer-specific blob. Neutral consumers stash this without reading
   * it; producers carry their own flags here (PIE / live-coding state, etc.).
   */
  meta: Record<string, unknown>;

  // ── legacy aliases — retained for back-compat; neutral consumers read
  //    `ready`/`meta`. Safe to drop once no legacy poller remains. ──
  /** LEGACY alias of `ready`. True when the last watchdog classification was not "down". */
  editorUp: boolean;
  /** LEGACY alias of `meta.pieActive`. */
  pieActive: boolean;
  /** LEGACY alias of `meta.liveCodingInProgress`. */
  liveCodingInProgress: boolean;

  /** Basename of UNREAL_PROJECT_ROOT, or null when unset. */
  project: string | null;
  /** Epoch ms of the last watchdog probe, or null before the first one. */
  lastProbeAt: number | null;
  /** Pixel Streaming state; present only when the plugin reports it. */
  stream?: StreamView;
  /**
   * Which editor process this answer describes; present only when the plugin
   * reports its pid and the editor is not down. `sinceMs`: epoch ms at which this
   * server first got an answer from that process (not the process's start time).
   */
  editor?: EditorView;
  /**
   * Present ONLY while the editor is alive but cannot serve commands: an engine
   * modal dialog is up (`reason:"modal_dialog"`, with its title/text/buttons), or
   * the bridge is not answering (`reason:"unresponsive"` — a long command or a
   * hang). `phase` keeps its last known value and `ready`/`editorUp` stay true:
   * the editor is NOT down. `meta.blocked` mirrors `reason`.
   */
  blocked?: BlockedView;
}

export interface BlockedView {
  reason: "modal_dialog" | "unresponsive";
  /** Epoch ms since when the editor has been blocked. */
  sinceMs: number;
  title?: string;
  text?: string;
  buttons?: string[];
}

export interface EditorView {
  pid: number;
  sinceMs: number;
}

export interface StreamView {
  active: boolean;
  viewerPort: number | null;
  streamers: string[];
}

/** Map the bridge's snake_case `stream` field to the /status camelCase view.
 *  Returns undefined (field omitted) when the cached probe has no stream. */
function streamViewOf(status: Record<string, unknown> | null): StreamView | undefined {
  const stream = status?.stream;
  if (typeof stream !== "object" || stream === null || Array.isArray(stream)) return undefined;
  const s = stream as Record<string, unknown>;
  return {
    active: s.active === true,
    viewerPort: typeof s.viewer_port === "number" ? s.viewer_port : null,
    streamers: Array.isArray(s.streamers)
      ? s.streamers.filter((id): id is string => typeof id === "string")
      : [],
  };
}

function send(res: ServerResponse, code: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(text);
}

/** Handle a /status* request. Returns true if it owned the request. */
export async function handleStatusHttp(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const pathname = (req.url ?? "").split("?")[0];
  if (!pathname || !pathname.startsWith("/status")) return false;

  if (req.method === "GET" && pathname === "/status") {
    const snap = getLastEditorStatus();
    const phase = snap?.phase ?? "down";
    // Same env-first convention as domains/editor.ts — config.ts does not
    // wrap UNREAL_PROJECT_ROOT.
    const projectRoot = process.env.UNREAL_PROJECT_ROOT;
    const ready = phase !== "down";
    const pieActive = snap?.status?.pie_active === true;
    const liveCodingInProgress = snap?.status?.live_coding_in_progress === true;
    const view: StatusView = {
      // Neutral fields (primary contract).
      ready,
      phase,
      meta: { pieActive, liveCodingInProgress },
      // Legacy aliases (dual-emit for back-compat).
      editorUp: ready,
      pieActive,
      liveCodingInProgress,
      project: projectRoot ? basename(projectRoot.replace(/[\\/]+$/, "")) || null : null,
      lastProbeAt: snap?.probedAt ?? null,
    };
    const stream = streamViewOf(snap?.status ?? null);
    if (stream) view.stream = stream;
    // Read AFTER getLastEditorStatus(): that call drops the identity of a process that is gone.
    const identity = getEditorIdentity();
    if (ready && identity) view.editor = { pid: identity.pid, sinceMs: identity.since };
    // Alive-but-blocked (a modal dialog, or a bridge that is not answering). Only
    // present while blocked, so every pre-existing field/shape is unchanged.
    if (snap?.blocked) {
      view.blocked = {
        reason: snap.blocked.reason,
        sinceMs: snap.blocked.since,
        ...(snap.blocked.title !== undefined ? { title: snap.blocked.title } : {}),
        ...(snap.blocked.text !== undefined ? { text: snap.blocked.text } : {}),
        ...(snap.blocked.buttons !== undefined ? { buttons: snap.blocked.buttons } : {}),
      };
      view.meta.blocked = snap.blocked.reason;
    }
    send(res, 200, view);
    return true;
  }

  send(res, 404, { ok: false, error: `no status route for ${req.method} ${pathname}` });
  return true;
}
