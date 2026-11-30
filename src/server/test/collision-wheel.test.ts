/**
 * GAP-113 (mesh_set_collision trace-flag-only + dry_run) and GAP-114 (pie_send_mouse
 * wheel) — the server half, plus a source contract over the C++ (which cannot be
 * compiled or run here).
 *
 * Pinned here:
 *   1. mesh_set_collision: `shape` is optional and omitted from the wire when empty
 *      (the handler then keeps the authored geometry); `dry_run` is a native field,
 *      sent on the wire, and the tool left BOTH dry-run blocklists; the C++ refuses
 *      a call that changes nothing, reads dry_run after every validation and before
 *      the first mutation, and the trace-flag write invalidates + recooks the
 *      physics data instead of a bare field write.
 *   2. pie_send_mouse: event_type "wheel" + wheel_delta forwarded (and wheel_delta
 *      omitted for the other events); the C++ routes it through
 *      FSlateApplication::ProcessMouseWheelOrGestureEvent behind the same
 *      minimized-window refusal as the other pointer events.
 *   3. Plugin protocol 7 names both; the split files stay under 600 lines.
 *
 * No editor: a mock bridge on a loopback port.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UnrealConnection } from "../src/bridge/connection.ts";
import { DRY_RUN_UNSUPPORTED } from "../src/bridge/gates.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";

const registry = buildRegistry();

type Wire = { type: string; params: Record<string, unknown> };

function startBridge() {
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
          socket.write(JSON.stringify({ status: "success", result: { ready: true, protocol: 7 } }) + "\n");
          return;
        }
        received.push(msg);
        socket.write(JSON.stringify({ status: "success", result: { ok: true } }) + "\n");
      },
    },
  });
  return { port: server.port, received, stop: () => server.stop(true) };
}

let bridge: ReturnType<typeof startBridge> | undefined;
afterEach(() => {
  bridge?.stop();
  bridge = undefined;
});

async function runTool(name: string, raw: Record<string, unknown>, conn: UnrealConnection): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("mesh_set_collision (GAP-113)", () => {
  test("shape is optional; dry_run is native and the tool left both dry-run blocklists", () => {
    const def = registry.get("mesh_set_collision") as ToolDef;
    expect(validateToolArgs(def, { asset_path: "/Game/M/SM_A", collision_trace_flag: "default" }).ok).toBe(true);
    expect(validateToolArgs(def, { asset_path: "/Game/M/SM_A", shape: "box", dry_run: true }).ok).toBe(true);
    expect("dry_run" in def.input.shape).toBe(true);
    expect(DRY_RUN_UNSUPPORTED.has("mesh_set_collision")).toBe(false);
    expect(def.annotations?.dryRunUnsupported).not.toBe(true);
    expect(def.annotations?.blockedDuringPie).toBe(true);
    expect(def.description).toContain("Omit shape to change ONLY the trace flag");

    const isBlocked = read("Private", "Commands", "MCPCommonUtils.cpp");
    const dryRunList = isBlocked.slice(
      isBlocked.indexOf("bool FMCPCommonUtils::IsBlockedFromDryRun"),
      isBlocked.indexOf("bool FMCPCommonUtils::IsBlockedDuringPie"),
    );
    expect(dryRunList).not.toContain('TEXT("mesh_set_collision")');
    const pieList = isBlocked.slice(isBlocked.indexOf("bool FMCPCommonUtils::IsBlockedDuringPie"));
    expect(pieList).toContain('TEXT("mesh_set_collision")');
  });

  test("wire: an empty shape is omitted (geometry kept); dry_run is sent", async () => {
    bridge = startBridge();
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    await runTool("mesh_set_collision", { asset_path: "/Game/M/SM_A", collision_trace_flag: "default", dry_run: true }, conn);
    await runTool("mesh_set_collision", { asset_path: "/Game/M/SM_A", shape: "box" }, conn);
    expect(bridge.received.map((m) => m.type)).toEqual(["mesh_set_collision", "mesh_set_collision"]);
    const traceOnly = bridge.received[0]!.params;
    expect("shape" in traceOnly).toBe(false);
    expect(traceOnly.collision_trace_flag).toBe("default");
    expect(traceOnly.dry_run).toBe(true);
    const shaped = bridge.received[1]!.params;
    expect(shaped.shape).toBe("box");
    expect("collision_trace_flag" in shaped).toBe(false);
    expect(shaped.dry_run).toBe(false);
  });

  test("C++: refuses a no-op, previews after validation and before any mutation, rebuilds physics for the flag", () => {
    const src = code(read("Private", "Commands", "MCPMeshCommands_Collision.cpp"));
    const handler = src.slice(src.indexOf("FMCPMeshCommands::HandleSetStaticMeshCollision"), src.indexOf("FMCPMeshCommands::HandleGetStaticMeshCollision"));
    expect(handler).toContain("if (!bHasShape && !bHasTraceFlag)");
    expect(handler).not.toContain("Missing required param: shape");
    const dry = handler.indexOf("FMCPCommonUtils::ParseDryRun(Params)");
    expect(dry).toBeGreaterThan(0);
    // every validation precedes the preview ...
    for (const check of ["StartsWith(TEXT(\"/Engine/\"))", "ParseCollisionTraceFlagLocal(", "Unknown shape", "GEditor->PlayWorld != nullptr", "IsMeshDescriptionValid(0)", "HullCount <= 0"]) {
      const at = handler.indexOf(check);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(dry);
    }
    // ... and every mutation follows it.
    for (const mutation of ["RemoveCollisions(Mesh)", "AddSimpleCollisions(", "SetConvexDecompositionCollisions(", "ApplyMeshCollisionTraceFlag(Mesh", "SaveStaticMeshPackage("]) {
      expect(handler.indexOf(mutation)).toBeGreaterThan(dry);
    }
    // Without a shape no geometry call runs: each is behind its own shape branch.
    expect(handler).toContain("if (bIsSimpleShape)");
    expect(handler).toContain("else if (bIsConvex)");
    expect(handler).toContain("else if (bIsNone)");
    // The flag write rebuilds the cooked physics data, as the engine's own collision edits do.
    const apply = src.slice(src.indexOf("void ApplyMeshCollisionTraceFlag"), src.indexOf("FMCPMeshCommands::HandleSetStaticMeshCollision"));
    for (const step of ["BodySetup->Modify()", "InvalidatePhysicsData()", "CreatePhysicsMeshes()", "RecreatePhysicsState()", "Mesh->PostEditChange()", "Mesh->MarkPackageDirty()"]) {
      expect(apply).toContain(step);
    }
    expect(read("Private", "Commands", "MCPMeshCommands_Collision.cpp").split("\n").length).toBeLessThanOrEqual(600);
  });
});

describe("pie_send_mouse wheel (GAP-114)", () => {
  test("schema: wheel is an event type; wheel_delta is an optional number", () => {
    const def = registry.get("pie_send_mouse") as ToolDef;
    expect(validateToolArgs(def, { x: 10, y: 10, event_type: "wheel", wheel_delta: -3 }).ok).toBe(true);
    expect(validateToolArgs(def, { x: 10, y: 10, event_type: "wheel", wheel_delta: "down" }).ok).toBe(false);
    expect(validateToolArgs(def, { x: 10, y: 10, event_type: "scroll" }).ok).toBe(false);
    expect(def.description).toContain("'wheel'");
  });

  test("wire: wheel_delta is forwarded for a wheel and omitted otherwise", async () => {
    bridge = startBridge();
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    await runTool("pie_send_mouse", { x: 100, y: 200, event_type: "wheel", wheel_delta: -2.5 }, conn);
    await runTool("pie_send_mouse", { x: 100, y: 200, event_type: "click" }, conn);
    expect(bridge.received.map((m) => m.type)).toEqual(["pie_send_mouse", "pie_send_mouse"]);
    expect(bridge.received[0]!.params).toEqual({
      x: 100,
      y: 200,
      event_type: "wheel",
      wheel_delta: -2.5,
      button: "left",
      coordinate_space: "viewport",
    });
    expect("wheel_delta" in bridge.received[1]!.params).toBe(false);
  });

  test("C++: the wheel goes through ProcessMouseWheelOrGestureEvent after the minimized-window refusal", () => {
    const mouse = read("Private", "Commands", "MCPPieInput_Mouse.cpp");
    const src = code(mouse);
    expect(src).toContain('EventTypeStr == TEXT("wheel")');
    expect(src).toContain('TryGetNumberField(TEXT("wheel_delta"), WheelDelta)');
    expect(src).toContain("App.ProcessMouseWheelOrGestureEvent(WheelEvent, nullptr)");
    // A zero delta is dropped unrouted by Slate — refused instead of "succeeding".
    expect(src).toContain("WheelDelta == 0.0");
    const refusal = src.indexOf("MCPUnattended::IsPieWindowMinimized()");
    const sent = src.indexOf("bHandled = SendWheel()");
    expect(refusal).toBeGreaterThan(0);
    expect(sent).toBeGreaterThan(refusal);
    expect(src).toContain('Result->SetStringField(TEXT("widget_under_point"), WidgetUnderPoint)');
    expect(src).toContain('Result->SetBoolField(TEXT("handled"), bHandled)');
    // The bridge still dispatches the command; the split keeps both files under 600 lines.
    expect(read("Private", "MCPBridge.cpp")).toContain('CommandType == TEXT("pie_send_mouse")');
    expect(mouse.split("\n").length).toBeLessThanOrEqual(600);
    expect(read("Private", "Commands", "MCPPieInput.cpp").split("\n").length).toBeLessThanOrEqual(600);
  });
});

describe("plugin protocol 7", () => {
  test("names both changes and the C++ level carries them", () => {
    expect(PLUGIN_PROTOCOL.meshCollisionTraceOnly).toBe(7);
    expect(PLUGIN_PROTOCOL.mouseWheel).toBe(7);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(7);
  });
});
