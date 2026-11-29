/**
 * The per-command wait budget, pinned on the server side.
 *
 * The defect this guards against: the editor bridge has ONE thread, and it waited
 * without bound for the game thread to finish each command. One Python script that
 * stalled the game thread (a synchronous asset load during PIE) therefore took the
 * whole bridge down with it — every later call, `mcp_status` included, timed out
 * behind a wait nobody was reading any more.
 *
 * The fix has two halves. The plugin half (C++, not testable here) stops waiting
 * when the budget runs out and refuses later commands while the abandoned one is
 * still running. This file pins the server half:
 *   1. every command carries `wait_budget_ms` at the TOP level of the wire message
 *      (never inside `params`), and the budget ends before our own receive timer;
 *   2. `editor_python_run timeout_ms` IS that budget, moves the receive timer with
 *      it, and never reaches the Python handler as a parameter;
 *   3. the bridge's explicit `timeout` / `engine_busy` answers reach the caller
 *      unchanged, with the fields that say whether the script is still running;
 *   4. a bridge that never answers (an older plugin) is still bounded for the
 *      caller, at timeout_ms plus the margin;
 *   5. `mcp_status` documents the fields that expose a script still in flight.
 *
 * No editor: a mock bridge on a loopback port.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RECV_MARGIN_MS, UnrealConnection, waitBudgetFor } from "../src/bridge/connection.ts";
import {
  PYTHON_TIMEOUT_DEFAULT_MS,
  PYTHON_TIMEOUT_MAX_MS,
  PYTHON_TIMEOUT_MIN_MS,
} from "../src/domains/editor.ts";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";

const registry = buildRegistry();

type Wire = { type: string; params: Record<string, unknown>; wait_budget_ms?: number };

/**
 * A mock bridge that records every wire message. `reply` decides the answer for a
 * real command; returning undefined means "never answer" (a stalled bridge).
 */
function startRecordingBridge(reply?: (msg: Wire) => unknown) {
  const received: Wire[] = [];
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        let msg: Wire;
        try {
          msg = JSON.parse(new TextDecoder().decode(data));
        } catch {
          return;
        }
        if (msg.type === "mcp_status") {
          socket.write(JSON.stringify({ status: "success", result: { ready: true, protocol: 4 } }));
          return;
        }
        received.push(msg);
        const answer = reply ? reply(msg) : { status: "success", result: { ok: true } };
        if (answer !== undefined) socket.write(JSON.stringify(answer));
      },
    },
  });
  return { port: server.port, received, stop: () => server.stop(true) };
}

let bridge: ReturnType<typeof startRecordingBridge> | undefined;
afterEach(() => {
  bridge?.stop();
  bridge = undefined;
});

/** Validate + dispatch a tool exactly as the server does, over a real connection. */
async function runTool(name: string, raw: Record<string, unknown>, conn: UnrealConnection): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

describe("wire wait budget", () => {
  test("every command carries a top-level wait_budget_ms that ends before the receive timer", async () => {
    bridge = startRecordingBridge();
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    await conn.sendCommand("actor_get_in_level", {});
    await conn.sendCommand("pie_start", {});

    const [normal, large] = bridge.received;
    // 30 s receive timeout → 27.5 s budget; 300 s → 297.5 s.
    expect(normal!.wait_budget_ms).toBe(30_000 - RECV_MARGIN_MS);
    expect(large!.wait_budget_ms).toBe(300_000 - RECV_MARGIN_MS);
    // Transport metadata, not a handler parameter.
    expect("wait_budget_ms" in normal!.params).toBe(false);
    expect(waitBudgetFor("actor_get_in_level")).toBe(normal!.wait_budget_ms!);
  });

  test("captures confirmed on the bridge's own thread leave room for that second stage", () => {
    // The bridge polls up to 12 s for the output file AFTER the handler returned;
    // handler wait + file wait must fit inside the 30 s receive timeout.
    for (const command of ["editor_screenshot", "pie_capture_from_pose"]) {
      expect(waitBudgetFor(command) + 12_000).toBeLessThan(30_000);
    }
  });

  test("an explicit budget is sent as given and clamped to a sane minimum", async () => {
    bridge = startRecordingBridge();
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    await conn.sendCommand("editor_python_run", { source: "x" }, { waitBudgetMs: 45_000 });
    await conn.sendCommand("editor_python_run", { source: "x" }, { waitBudgetMs: 5 });
    expect(bridge.received.map((m) => m.wait_budget_ms)).toEqual([45_000, 1_000]);
  });
});

describe("editor_python_run timeout_ms", () => {
  test("defaults to 60 s, is bounded, and rejects out-of-range values before anything is sent", async () => {
    expect(PYTHON_TIMEOUT_DEFAULT_MS).toBe(60_000);
    bridge = startRecordingBridge();
    const conn = new UnrealConnection("127.0.0.1", bridge.port);

    await runTool("editor_python_run", { source: "print(1)" }, conn);
    await runTool("editor_python_run", { source: "print(1)", timeout_ms: 5_000 }, conn);
    expect(bridge.received.map((m) => m.wait_budget_ms)).toEqual([PYTHON_TIMEOUT_DEFAULT_MS, 5_000]);
    // The Python handler never sees it: the wire params are unchanged.
    expect(bridge.received.map((m) => m.params)).toEqual([{ source: "print(1)" }, { source: "print(1)" }]);

    for (const bad of [PYTHON_TIMEOUT_MIN_MS - 1, PYTHON_TIMEOUT_MAX_MS + 1, 1500.5, "60000"]) {
      const refused = await runTool("editor_python_run", { source: "x", timeout_ms: bad }, conn);
      expect(refused.status).toBe("error");
      expect(refused.error_code).toBe("invalid_params");
    }
    expect(bridge.received.length).toBe(2);
  });

  test("the bridge's `timeout` answer (script still running) reaches the caller unchanged", async () => {
    bridge = startRecordingBridge((msg) => ({
      status: "error",
      error: `Command '${msg.type}' was still running on the editor's game thread after 2s.`,
      error_code: "timeout",
      error_hint: "The Python script is still running on the game thread",
      result: { command_executed: true, still_running: true, waited_ms: 2000, wait_budget_ms: msg.wait_budget_ms },
    }));
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const env = await runTool("editor_python_run", { source: "while True: pass", timeout_ms: 2_000 }, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("timeout");
    expect(env.result.still_running).toBe(true);
    expect(env.result.command_executed).toBe(true);
    expect(env.result.wait_budget_ms).toBe(2_000);
  });

  test("a later call is answered at once with engine_busy while that script is in flight", async () => {
    const inFlight = { command: "editor_python_run", running_for_ms: 95_000, abandoned: true, python: true };
    bridge = startRecordingBridge((msg) => ({
      status: "error",
      error: `The editor's game thread is still running 'editor_python_run'; command '${msg.type}' was NOT run.`,
      error_code: "engine_busy",
      result: { command_executed: false, game_thread_command: inFlight },
    }));
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const started = Date.now();
    const env = await conn.sendCommand("actor_get_in_level", {});
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(env.error_code).toBe("engine_busy");
    expect((env.result as any).command_executed).toBe(false);
    expect((env.result as any).game_thread_command).toEqual(inFlight);
    // Sent once: an explicit refusal is an answer, not a transport failure to retry.
    expect(bridge.received.length).toBe(1);
  });

  test(
    "a bridge that never answers (older plugin) is still bounded for the caller",
    async () => {
      bridge = startRecordingBridge(() => undefined);
      const conn = new UnrealConnection("127.0.0.1", bridge.port);
      const started = Date.now();
      const env = await runTool("editor_python_run", { source: "x", timeout_ms: 1_000 }, conn);
      const elapsed = Date.now() - started;
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("engine_busy");
      expect(env.error).toMatch(/may still be executing/i);
      // timeout_ms + the receive margin, not the 30 s default.
      expect(elapsed).toBeGreaterThanOrEqual(1_000);
      expect(elapsed).toBeLessThan(1_000 + RECV_MARGIN_MS + 2_000);
      // Not re-sent: the script may be running.
      expect(bridge.received.length).toBe(1);
    },
    15_000,
  );
});

describe("status + plugin contract", () => {
  test("mcp_status documents the in-flight fields", () => {
    const description = registry.get("mcp_status")!.description;
    expect(description).toContain("game_thread_command");
    expect(description).toContain("python_in_flight");
  });

  test("the plugin reads the same wire key and reports the same status fields", () => {
    const plugin = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP/Private");
    const runnable = readFileSync(join(plugin, "MCPServerRunnable.cpp"), "utf8");
    const state = readFileSync(join(plugin, "MCPEditorState.cpp"), "utf8");
    const bridgeCpp = readFileSync(join(plugin, "MCPBridge.cpp"), "utf8");
    expect(runnable).toContain('TEXT("wait_budget_ms")');
    expect(state).toContain('TEXT("game_thread_command")');
    expect(state).toContain('TEXT("python_in_flight")');
    // The fields this suite's mock answers carry are the ones the bridge writes.
    for (const field of ["command_executed", "still_running", "waited_ms", "wait_budget_ms"]) {
      expect(bridgeCpp).toContain(`TEXT("${field}")`);
    }
  });
});
