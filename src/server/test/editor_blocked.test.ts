/**
 * "Editor alive but blocked" is never reported as "down".
 *
 * The defect class this guards against: an engine modal dialog (or any long stall)
 * parks the editor's game thread; the bridge stops answering; its 5-slot listen
 * backlog fills with unanswered probes and the next probe is REFUSED — which the
 * watchdog used to read as `phase:"down"` while the editor was alive.
 *
 * Arrange: probe outcomes fed straight into the watchdog's pure classifier
 * (`classifyProbe`) with an injected pid-liveness check — no sockets, no editor.
 * Observe: the snapshot it produces, and the body `GET /status` serves from it
 * (a real HTTP request against a throwaway loopback server).
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  classifyProbe,
  getEditorIdentity,
  getLastEditorStatus,
  identityAfter,
  withoutDeadEditor,
  __test as lifecycle,
  type EditorStatusSnapshot,
} from "../src/bridge/lifecycle.ts";
import { handleStatusHttp } from "../src/status/http.ts";

const NOW = 1_800_000_000_000;
const alive = () => true;
const dead = () => false;

const interactive: EditorStatusSnapshot = {
  phase: "interactive",
  status: { ready: true, pie_active: false, pid: 4242 },
  probedAt: NOW - 5000,
  blocked: null,
};

describe("classifyProbe", () => {
  test("an answered probe is the truth, and is not blocked", () => {
    const snap = classifyProbe(null, { phase: "interactive", status: { ready: true, pid: 1 } }, NOW);
    expect(snap).toEqual({ phase: "interactive", status: { ready: true, pid: 1 }, probedAt: NOW, blocked: null });
  });

  test("a reported modal dialog marks the editor blocked, with the dialog's details", () => {
    const snap = classifyProbe(
      interactive,
      {
        phase: "interactive",
        status: {
          ready: true,
          pid: 4242,
          modal_dialog: {
            active: true,
            title: "Blueprint Compilation Errors",
            text: "Are you sure you want to Play in Editor?",
            buttons: ["Play in Editor", "Cancel"],
            blocked_for_ms: 12_000,
          },
        },
      },
      NOW,
    );
    expect(snap.phase).toBe("interactive");
    expect(snap.blocked).toEqual({
      reason: "modal_dialog",
      since: NOW - 12_000,
      title: "Blueprint Compilation Errors",
      text: "Are you sure you want to Play in Editor?",
      buttons: ["Play in Editor", "Cancel"],
    });
  });

  test("modal_dialog.active:false is not blocked", () => {
    const snap = classifyProbe(
      interactive,
      { phase: "interactive", status: { ready: true, modal_dialog: { active: false } } },
      NOW,
    );
    expect(snap.blocked).toBeNull();
  });

  test("connected-but-unanswered keeps the last phase and marks it unresponsive", () => {
    const snap = classifyProbe(interactive, { phase: "busy", status: null }, NOW, alive);
    expect(snap.phase).toBe("interactive");
    expect(snap.status).toEqual(interactive.status);
    expect(snap.blocked).toEqual({ reason: "unresponsive", since: NOW });
    // ...and `since` is sticky across consecutive unanswered probes.
    const later = classifyProbe(snap, { phase: "busy", status: null }, NOW + 7000, alive);
    expect(later.blocked).toEqual({ reason: "unresponsive", since: NOW });
    expect(later.probedAt).toBe(NOW + 7000);
  });

  test("a REFUSED probe is 'blocked', not 'down', while the editor process is alive", () => {
    // The listen backlog is full: connect is refused, but pid 4242 still exists.
    const busy = classifyProbe(interactive, { phase: "busy", status: null }, NOW, alive);
    const refused = classifyProbe(busy, { phase: "down", status: null }, NOW + 7000, alive);
    expect(refused.phase).toBe("interactive");
    expect(refused.blocked).toEqual({ reason: "unresponsive", since: NOW });
  });

  test("a refused probe IS 'down' once the editor process is gone", () => {
    const busy = classifyProbe(interactive, { phase: "busy", status: null }, NOW, alive);
    const refused = classifyProbe(busy, { phase: "down", status: null }, NOW + 7000, dead);
    expect(refused).toEqual({ phase: "down", status: null, probedAt: NOW + 7000, blocked: null });
  });

  test("a refused probe with no known pid stays 'down' (nothing proves the editor alive)", () => {
    const noPid: EditorStatusSnapshot = { ...interactive, status: { ready: true } };
    expect(classifyProbe(noPid, { phase: "down", status: null }, NOW, alive).phase).toBe("down");
    expect(classifyProbe(null, { phase: "down", status: null }, NOW, alive).phase).toBe("down");
  });

  test("an unanswered first probe is alive-but-unresponsive, not down", () => {
    const snap = classifyProbe(null, { phase: "busy", status: null }, NOW);
    expect(snap.phase).toBe("initializing");
    expect(snap.blocked?.reason).toBe("unresponsive");
  });

  test("recovery clears the blocked state", () => {
    const busy = classifyProbe(interactive, { phase: "busy", status: null }, NOW, alive);
    const back = classifyProbe(busy, { phase: "interactive", status: { ready: true, pid: 4242 } }, NOW + 9000);
    expect(back.blocked).toBeNull();
  });
});

describe("a snapshot never outlives its editor process (GAP-141)", () => {
  test("connected-but-unanswered after the old process is gone: a NEW editor that is starting, nothing kept", () => {
    const snap = classifyProbe(interactive, { phase: "busy", status: null }, NOW, dead);
    expect(snap).toEqual({
      phase: "initializing",
      status: null,
      probedAt: NOW,
      blocked: { reason: "unresponsive", since: NOW },
    });
  });

  test("withoutDeadEditor: a dead pid turns the cached snapshot into 'down', observed now", () => {
    expect(withoutDeadEditor(interactive, NOW, dead)).toEqual({ phase: "down", status: null, probedAt: NOW, blocked: null });
  });

  test("withoutDeadEditor: alive pid, no pid, down and null are returned as cached", () => {
    const noPid: EditorStatusSnapshot = { ...interactive, status: { ready: true } };
    const down: EditorStatusSnapshot = { phase: "down", status: null, probedAt: NOW - 5000, blocked: null };
    expect(withoutDeadEditor(interactive, NOW, alive)).toBe(interactive);
    expect(withoutDeadEditor(noPid, NOW, dead)).toBe(noPid);
    expect(withoutDeadEditor(down, NOW, dead)).toBe(down);
    expect(withoutDeadEditor(null, NOW, dead)).toBeNull();
  });

  test("identityAfter: `since` is set when a pid is first seen and kept while it stays", () => {
    const first = identityAfter(null, interactive, NOW);
    expect(first).toEqual({ pid: 4242, since: NOW });
    expect(identityAfter(first, { ...interactive, probedAt: NOW + 5000 }, NOW + 5000)).toBe(first);
  });

  test("identityAfter: another pid is another editor; 'down' has none; a snapshot without a pid keeps it", () => {
    const first = identityAfter(null, interactive, NOW);
    const other: EditorStatusSnapshot = { ...interactive, status: { ready: true, pid: 5151 } };
    expect(identityAfter(first, other, NOW + 30_000)).toEqual({ pid: 5151, since: NOW + 30_000 });
    expect(identityAfter(first, { phase: "down", status: null, probedAt: NOW, blocked: null }, NOW)).toBeNull();
    const starting: EditorStatusSnapshot = { phase: "initializing", status: null, probedAt: NOW, blocked: null };
    expect(identityAfter(first, starting, NOW)).toBe(first);
    expect(identityAfter(null, null, NOW)).toBeNull();
  });

  test("getLastEditorStatus drops a snapshot whose process is gone, and keeps it dropped", () => {
    lifecycle.setLastEditorStatus(interactive);
    expect(getLastEditorStatus(NOW, alive)).toBe(interactive);
    expect(getEditorIdentity()).toEqual({ pid: 4242, since: interactive.probedAt });
    expect(getLastEditorStatus(NOW + 1000, dead)).toEqual({ phase: "down", status: null, probedAt: NOW + 1000, blocked: null });
    expect(getEditorIdentity()).toBeNull();
    // The cache itself was replaced: a later read does not bring the dead editor back.
    expect(getLastEditorStatus(NOW + 2000, alive)?.phase).toBe("down");
    lifecycle.setLastEditorStatus(null);
  });
});

describe("GET /status distinguishes blocked from down", () => {
  let server: Server;
  let base: string;
  const savedProjectRoot = process.env.UNREAL_PROJECT_ROOT;

  beforeAll(async () => {
    delete process.env.UNREAL_PROJECT_ROOT;
    server = createServer((req, res) => {
      handleStatusHttp(req, res).catch(() => res.end());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (savedProjectRoot !== undefined) process.env.UNREAL_PROJECT_ROOT = savedProjectRoot;
  });
  afterEach(() => lifecycle.setLastEditorStatus(null));

  test("a modal dialog: editor up, phase kept, blocked block present", async () => {
    lifecycle.setLastEditorStatus({
      phase: "interactive",
      status: { ready: true, pie_active: false, live_coding_in_progress: false },
      probedAt: NOW,
      blocked: { reason: "modal_dialog", since: NOW - 3000, title: "Blueprint Compilation Errors", buttons: ["Play in Editor", "Cancel"] },
    });
    const body: any = await (await fetch(`${base}/status`)).json();
    expect(body.phase).toBe("interactive");
    expect(body.ready).toBe(true);
    expect(body.editorUp).toBe(true);
    expect(body.blocked).toEqual({
      reason: "modal_dialog",
      sinceMs: NOW - 3000,
      title: "Blueprint Compilation Errors",
      buttons: ["Play in Editor", "Cancel"],
    });
    expect(body.meta.blocked).toBe("modal_dialog");
  });

  test("unresponsive: still not 'down'", async () => {
    lifecycle.setLastEditorStatus({
      phase: "interactive",
      status: { ready: true },
      probedAt: NOW,
      blocked: { reason: "unresponsive", since: NOW - 20_000 },
    });
    const body: any = await (await fetch(`${base}/status`)).json();
    expect(body.phase).not.toBe("down");
    expect(body.editorUp).toBe(true);
    expect(body.blocked).toEqual({ reason: "unresponsive", sinceMs: NOW - 20_000 });
  });

  test("not blocked: no `blocked` key at all (pre-existing shape unchanged)", async () => {
    lifecycle.setLastEditorStatus({ phase: "interactive", status: { ready: true }, probedAt: NOW, blocked: null });
    const body: any = await (await fetch(`${base}/status`)).json();
    expect("blocked" in body).toBe(false);
    expect(body.meta).toEqual({ pieActive: false, liveCodingInProgress: false });
  });

  test("the editor block names the process; after that process is killed the answer is 'down' at once (GAP-141)", async () => {
    // A real child process stands in for the editor: its pid is alive, then it is killed.
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      lifecycle.setLastEditorStatus({
        phase: "interactive",
        status: { ready: true, pid: child.pid },
        probedAt: NOW,
        blocked: null,
      });
      const up: any = await (await fetch(`${base}/status`)).json();
      expect(up.phase).toBe("interactive");
      expect(up.editor).toEqual({ pid: child.pid, sinceMs: NOW });
      expect(up.lastProbeAt).toBe(NOW);

      child.kill();
      await child.exited;
      const before = Date.now();
      const gone: any = await (await fetch(`${base}/status`)).json();
      expect(gone.phase).toBe("down");
      expect(gone.ready).toBe(false);
      expect(gone.editorUp).toBe(false);
      expect("editor" in gone).toBe(false);
      expect(gone.lastProbeAt).toBeGreaterThanOrEqual(before);
    } finally {
      child.kill();
    }
  });

  test("no pid reported (an older plugin): no `editor` key, the cached answer is served as before", async () => {
    lifecycle.setLastEditorStatus({ phase: "interactive", status: { ready: true }, probedAt: NOW, blocked: null });
    const body: any = await (await fetch(`${base}/status`)).json();
    expect(body.phase).toBe("interactive");
    expect("editor" in body).toBe(false);
  });
});
