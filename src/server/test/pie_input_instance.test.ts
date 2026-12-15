/**
 * GAP-140 — `pie_send_mouse` / `pie_send_keystrokes` `pie_instance` (plugin protocol 17): send
 * synthetic input to ONE named PIE instance instead of "the first PIE world with a viewport", and
 * never click blind — the mouse event is refused when Slate would hand it to another window.
 * Pinned without an editor:
 *
 *   1. the schema: `pie_instance` is an optional non-negative integer on both tools;
 *   2. the wire: omitted = exactly the old payload (no key, no protocol probe needed); given =
 *      forwarded verbatim (the mouse once, the keys on every event);
 *   3. the protocol gate: below plugin protocol 17 a call with `pie_instance` is refused with
 *      feature_disabled and nothing is sent (an older binary would ignore it and send to the
 *      first PIE world);
 *   4. the C++ source contract (not compiled here — its source is read): the instance is resolved
 *      by FWorldContext::PIEInstance, the receiving window is the captor's or the hit test's, and
 *      the refusal happens before any event is sent.
 *
 * The behaviour itself (two PIE windows, one covering the other) needs a live editor: the
 * "Verify live" steps in docs/BUGS.md GAP-140.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";

const registry = buildRegistry();
const PLUGIN = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
/** Code only: block and line comments dropped, so prose is never matched. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

function fakeConn(protocol?: number) {
  const sent: { command: string; params: Record<string, unknown> }[] = [];
  let probes = 0;
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      if (command === "mcp_status") {
        probes++;
        const result: Record<string, unknown> = { ready: true };
        if (protocol !== undefined) result.protocol = protocol;
        return { status: "success", result };
      }
      sent.push({ command, params });
      return { status: "success", result: { echoed: command } };
    },
  };
  return { conn, sent, probes: () => probes };
}

async function run(name: string, raw: Record<string, unknown>, conn: ReturnType<typeof fakeConn>["conn"]): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

const KEY = { actions: [{ key: "W", event_type: "pressed" }] };

describe("pie_instance (schema)", () => {
  for (const tool of ["pie_send_mouse", "pie_send_keystrokes"]) {
    test(`${tool}: optional non-negative integer`, () => {
      const def = registry.get(tool) as ToolDef;
      const base = tool === "pie_send_mouse" ? { x: 1, y: 2 } : KEY;
      expect(validateToolArgs(def, base).ok).toBe(true);
      expect(validateToolArgs(def, { ...base, pie_instance: 0 }).ok).toBe(true);
      expect(validateToolArgs(def, { ...base, pie_instance: 2 }).ok).toBe(true);
      for (const bad of [-1, 1.5, "1", null]) {
        expect(validateToolArgs(def, { ...base, pie_instance: bad }).ok).toBe(false);
      }
      expect(def.description).toContain("pie_instance");
    });
  }

  test("pie_send_mouse still names its bridge command (coverage gate keys off it)", () => {
    expect(registry.get("pie_send_mouse")!.command).toBe("pie_send_mouse");
  });
});

describe("pie_instance (wire)", () => {
  test("pie_send_mouse omitted → the old payload exactly, no protocol probe", async () => {
    const f = fakeConn(); // a pre-protocol plugin: still works without the parameter
    await run("pie_send_mouse", { x: 10, y: 20, event_type: "click" }, f.conn);
    expect(f.sent).toEqual([
      {
        command: "pie_send_mouse",
        params: { x: 10, y: 20, event_type: "click", button: "left", coordinate_space: "viewport" },
      },
    ]);
    expect(f.probes()).toBe(0);
  });

  test("pie_send_mouse given → forwarded verbatim (with the other optionals)", async () => {
    const f = fakeConn(PLUGIN_PROTOCOL.pieInputInstance);
    await run(
      "pie_send_mouse",
      { x: 10, y: 20, event_type: "wheel", wheel_delta: -1, modifiers: { ctrl: true }, pie_instance: 1 },
      f.conn,
    );
    expect(f.sent).toEqual([
      {
        command: "pie_send_mouse",
        params: {
          x: 10,
          y: 20,
          event_type: "wheel",
          button: "left",
          coordinate_space: "viewport",
          wheel_delta: -1,
          modifiers: { ctrl: true },
          pie_instance: 1,
        },
      },
    ]);
  });

  test("pie_send_keystrokes omitted → no pie_instance key; given → on every event", async () => {
    const plain = fakeConn();
    await run("pie_send_keystrokes", KEY, plain.conn);
    expect("pie_instance" in plain.sent[0]!.params).toBe(false);
    expect(plain.probes()).toBe(0);

    const f = fakeConn(PLUGIN_PROTOCOL.pieInputInstance);
    const env = await run(
      "pie_send_keystrokes",
      {
        actions: [
          { key: "I", event_type: "pressed" },
          { key: "I", event_type: "released" },
        ],
        pie_instance: 0,
      },
      f.conn,
    );
    expect(env.events_sent).toBe(2);
    expect(f.sent.map((s) => s.params.pie_instance)).toEqual([0, 0]);
  });
});

describe("pie_instance (protocol gate)", () => {
  test("PLUGIN_PROTOCOL.pieInputInstance is 17 and the plugin declares at least that", () => {
    expect(PLUGIN_PROTOCOL.pieInputInstance).toBe(17);
    const m = read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/);
    expect(Number(m![1])).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.pieInputInstance);
  });

  for (const [tool, raw] of [
    ["pie_send_mouse", { x: 1, y: 2, event_type: "click", pie_instance: 1 }],
    ["pie_send_keystrokes", { ...KEY, pie_instance: 1 }],
  ] as const) {
    test(`${tool}: below protocol 17 → feature_disabled, nothing sent`, async () => {
      for (const level of [undefined, 9, 16]) {
        const f = fakeConn(level);
        const env = await run(tool, raw as Record<string, unknown>, f.conn);
        expect(env.status).toBe("error");
        expect(env.error_code).toBe("feature_disabled");
        expect(env.error).toContain(`${tool} pie_instance`);
        expect(f.sent).toEqual([]);
      }
    });
  }

  test("an unknown parameter is still refused (strict validation), e.g. a misspelt pie_instances", () => {
    const def = registry.get("pie_send_mouse") as ToolDef;
    const checked = validateToolArgs(def, { x: 1, y: 2, pie_instances: 1 });
    expect(checked.ok).toBe(false);
  });
});

describe("pie_instance (C++ source contract — not compiled here)", () => {
  const internal = code(read("Private", "Commands", "MCPPieInput_Internal.h"));
  const keys = read("Private", "Commands", "MCPPieInput.cpp");
  const mouse = read("Private", "Commands", "MCPPieInput_Mouse.cpp");
  const keysSrc = code(keys);
  const mouseSrc = code(mouse);

  test("the instance is resolved by FWorldContext::PIEInstance, with explicit refusals", () => {
    expect(internal).toContain("TSharedPtr<FJsonObject> ResolveRequestedPieInstance(");
    expect(keysSrc).toContain('Params->HasField(TEXT("pie_instance"))');
    expect(keysSrc).toContain("Context.PIEInstance == Instance");
    expect(keysSrc).toContain("EMCPErrorCode::NotInPie");
    expect(keysSrc).toContain("EMCPErrorCode::OutOfRange");
    expect(keysSrc).toContain('Err->SetArrayField(TEXT("pie_instances"), Known);');
    // Omitted keeps the old resolver.
    for (const src of [keysSrc, mouseSrc]) {
      expect(src).toContain("const bool bPIEActive = bInstanceGiven || Internal::FindPieViewport(Pie);");
    }
  });

  test("mouse: the receiving window is the captor's, else the hit test's — checked before any event", () => {
    expect(mouseSrc).toContain(
      "App.LocateWindowUnderMouse(ScreenPos, App.GetInteractiveTopLevelWindows(), false, static_cast<int32>(UserIndex))",
    );
    expect(mouseSrc).toContain("SlateUser->GetPointerCaptor(PointerIndex)");
    expect(mouseSrc).toContain("ReceivingWindow->IsDescendantOf(PieWindow)");
    const refusal = mouseSrc.indexOf('TEXT("click point covered by another window")');
    expect(refusal).toBeGreaterThan(0);
    for (const send of ["bHandled = SendMove()", "bHandled = SendWheel()", "bHandled = SendDown()", "bHandled = SendUp()"]) {
      expect(mouseSrc.indexOf(send)).toBeGreaterThan(refusal);
    }
    expect(mouseSrc).toContain('Err->SetBoolField(TEXT("window_covered"), true);');
    // Never reorders or activates a window to make a click land.
    expect(mouseSrc).not.toMatch(/BringToFront|ArrangeWindowToFront|BringWindowToFront|HACK_ForceToFront/);
  });

  test("keys: a named instance refuses when focus is outside its viewport, before the key is sent", () => {
    const refusal = keysSrc.indexOf("if (bInstanceGiven && !IsFocusInsideViewport(Pie.Widget, UserIndex))");
    expect(refusal).toBeGreaterThan(0);
    // The PIE-session send (the editor-level branch earlier in the handler sends no PIE key).
    expect(keysSrc.lastIndexOf("bHandled = SendSlateKey(Key, Modifiers, UserIndex, bPressed);")).toBeGreaterThan(refusal);
  });

  test("results report the instance and window used; files stay under 600 lines", () => {
    for (const src of [keysSrc, mouseSrc]) {
      expect(src).toContain('Result->SetNumberField(TEXT("pie_instance"), Pie.PieInstance);');
      expect(src).toContain('SetObjectField(TEXT("pie_window"), WindowObj);');
    }
    expect(mouseSrc).toContain('Result->SetStringField(TEXT("event_route"), EventRoute);');
    expect(keys.split("\n").length).toBeLessThanOrEqual(600);
    expect(mouse.split("\n").length).toBeLessThanOrEqual(600);
  });

  test("USAGE documents the parameter, the protocol level and the refusal text", () => {
    const usage = readFileSync(join(import.meta.dir, "../../../docs/USAGE.md"), "utf8");
    expect(usage).toContain("pie_instance");
    expect(usage).toContain("click point covered by another window");
    expect(usage).toMatch(/pie_send_mouse[^\n]*pie_instance[^\n]*\(level 17/);
  });
});
