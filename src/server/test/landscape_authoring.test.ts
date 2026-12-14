/**
 * landscape_create_from_heightmap + landscape_delete (GAP-136, plugin protocol 16). Pinned without an editor:
 *   1. registry: PIE-blocked mutators with a native dry_run (not on the unsupported list);
 *   2. wire: params forwarded as given (optional keys only when present), local exactly-one checks
 *      refuse a malformed grid source before anything is sent;
 *   3. the protocol gate: below plugin protocol 16 both tools are refused, nothing sent;
 *   4. the C++ source contract: dispatched by the bridge and the landscape handler; create validates
 *      everything before the dry-run branch and spawns only after it, goes through ALandscapeProxy::Import
 *      with a fresh guid, refuses a non-rendering editor, merges and reads back; delete refuses an invalid
 *      guid before anything else can destroy, and verifies the subsystem registration after the destroy.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UnrealConnection } from "../src/bridge/connection.ts";
import { DRY_RUN_UNSUPPORTED, isPieBlocked } from "../src/bridge/gates.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";

const CREATE = "landscape_create_from_heightmap";
const DELETE = "landscape_delete";
const registry = buildRegistry();

type Wire = { type: string; params: Record<string, unknown> };

function startBridge(protocol: number) {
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
        const terminator = protocol >= 5 ? "\n" : "";
        if (msg.type === "mcp_status") {
          socket.write(JSON.stringify({ status: "success", result: { ready: true, protocol } }) + terminator);
          return;
        }
        received.push(msg);
        socket.write(JSON.stringify({ status: "success", result: { success: true } }) + terminator);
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

const GRID = { label: "Ground", width: 8, height: 8 };
const FILE = { ...GRID, heightmap_path: "C:/data/ground.r16" };

describe("landscape authoring: registry", () => {
  test("both are PIE-blocked mutators with a native dry_run", () => {
    for (const name of [CREATE, DELETE]) {
      const def = registry.get(name)!;
      expect(def).toBeDefined();
      expect(def.domain).toBe("landscape");
      expect(def.command).toBe(name);
      expect(def.annotations?.readOnlyHint).not.toBe(true);
      expect(isPieBlocked(name)).toBe(true);
      expect(DRY_RUN_UNSUPPORTED.has(name)).toBe(false);
      expect("dry_run" in def.input.shape).toBe(true);
    }
    expect(registry.get(DELETE)!.annotations?.destructiveHint).toBe(true);
  });

  test("create: label/width/height required, sizes >= 2, samples in range, unknown keys refused", () => {
    const def = registry.get(CREATE) as ToolDef;
    expect(validateToolArgs(def, FILE).ok).toBe(true);
    expect(validateToolArgs(def, { width: 8, height: 8, heightmap_path: "C:/a.r16" }).ok).toBe(false);
    expect(validateToolArgs(def, { ...FILE, width: 1 }).ok).toBe(false);
    expect(validateToolArgs(def, { ...FILE, height: 2.5 }).ok).toBe(false);
    expect(validateToolArgs(def, { ...GRID, heights: [0, 65536] }).ok).toBe(false);
    expect(validateToolArgs(def, { ...GRID, heights: [0, -1] }).ok).toBe(false);
    expect(validateToolArgs(def, { ...FILE, visibility: [256] }).ok).toBe(false);
    expect(validateToolArgs(def, { ...FILE, scale: [100, 100, 100] }).ok).toBe(false);
    expect(validateToolArgs(def, { ...FILE, scale: { x: 100, y: 100, z: 100 } }).ok).toBe(true);
    expect(validateToolArgs(def, { ...FILE, heightmap: "C:/a.r16" }).ok).toBe(false);
  });

  test("delete: actor_name required", () => {
    const def = registry.get(DELETE) as ToolDef;
    expect(validateToolArgs(def, {}).ok).toBe(false);
    expect(validateToolArgs(def, { actor_name: "" }).ok).toBe(false);
    expect(validateToolArgs(def, { actor_name: "Ground" }).ok).toBe(true);
  });
});

describe("landscape authoring: wire", () => {
  test("create forwards the given keys only, with dry_run defaulting to false", async () => {
    bridge = startBridge(16);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    expect((await runTool(CREATE, FILE, conn)).status).toBe("success");
    const full = {
      ...FILE,
      visibility_path: "C:/data/holes.raw",
      quads_per_section: 7,
      sections_per_component: 1,
      location: { x: -6500, y: -10400, z: 0 },
      rotation: { pitch: 0, yaw: 0, roll: 0 },
      scale: { x: 100, y: 100, z: 50 },
      material: "/Game/M_Ground",
      paint_layers: [{ layer_info_path: "/Game/LI_Grass", weights_path: "C:/data/grass.raw" }],
      grid_size_components: 2,
      dry_run: true,
    };
    expect((await runTool(CREATE, full, conn)).status).toBe("success");
    expect(bridge.received.map((m) => m.type)).toEqual([CREATE, CREATE]);
    expect(bridge.received[0]!.params).toEqual({ ...FILE, dry_run: false });
    expect(bridge.received[1]!.params).toEqual(full);
  });

  test("create refuses a missing, doubled or ambiguous grid source locally; nothing is sent", async () => {
    bridge = startBridge(16);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const cases: Record<string, unknown>[] = [
      { ...GRID },
      { ...FILE, heights: [0, 1] },
      { ...FILE, visibility_path: "C:/v.raw", visibility: [0] },
      { ...FILE, paint_layers: [{ layer_info_path: "/Game/LI_Grass" }] },
      { ...FILE, paint_layers: [{ layer_info_path: "/Game/LI_Grass", weights_path: "C:/w.raw", weights: [0] }] },
    ];
    for (const raw of cases) {
      const env = await runTool(CREATE, raw, conn);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("invalid_argument");
    }
    expect(bridge.received.length).toBe(0);
  });

  test("delete forwards actor_name, allow_partitioned_world and dry_run (defaults false)", async () => {
    bridge = startBridge(16);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    expect((await runTool(DELETE, { actor_name: "Ground" }, conn)).status).toBe("success");
    expect((await runTool(DELETE, { actor_name: "Ground", dry_run: true, allow_partitioned_world: true }, conn)).status).toBe("success");
    expect(bridge.received[0]!.params).toEqual({ actor_name: "Ground", allow_partitioned_world: false, dry_run: false });
    expect(bridge.received[1]!.params).toEqual({ actor_name: "Ground", allow_partitioned_world: true, dry_run: true });
  });

  test("a plugin below protocol 16 is refused with feature_disabled and nothing is sent", async () => {
    bridge = startBridge(15);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    for (const [name, args] of [[CREATE, { ...FILE, dry_run: true }], [DELETE, { actor_name: "Ground", dry_run: true }]] as const) {
      const env = await runTool(name, args, conn);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("feature_disabled");
      expect(env.error).toContain("needs 16");
    }
    expect(bridge.received.length).toBe(0);
    expect(PLUGIN_PROTOCOL.landscapeAuthoring).toBe(16);
  });
});

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const lines = (text: string) => text.split("\n").length;

describe("landscape authoring: C++ source contract", () => {
  const CREATE_CPP = read("Private", "Commands", "MCPLandscapeCommands_Create.cpp");
  const INPUTS_CPP = read("Private", "Commands", "MCPLandscapeCommands_CreateInputs.cpp");
  const DELETE_CPP = read("Private", "Commands", "MCPLandscapeCommands_Delete.cpp");
  const create = code(CREATE_CPP);
  const del = code(DELETE_CPP);

  test("dispatched by the bridge and the landscape handler; PIE-blocked; protocol >= 16; files <= 600 lines", () => {
    for (const name of [CREATE, DELETE]) {
      expect(read("Private", "MCPBridge.cpp")).toContain(`CommandType == TEXT("${name}")`);
      expect(read("Private", "Commands", "MCPLandscapeCommands.cpp")).toContain(`CommandType == TEXT("${name}")`);
      expect(read("Private", "Commands", "MCPCommonUtils.cpp")).toContain(`TEXT("${name}")`);
    }
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.landscapeAuthoring);
    for (const text of [CREATE_CPP, INPUTS_CPP, DELETE_CPP, read("Private", "Commands", "MCPLandscapeCommands.cpp")]) {
      expect(lines(text)).toBeLessThanOrEqual(600);
    }
  });

  test("create: every refusal precedes the dry-run branch, the spawn follows it, Import with a fresh guid", () => {
    const dry = create.indexOf("FMCPCommonUtils::ParseDryRun(Params)");
    const spawn = create.indexOf("SpawnActor<ALandscape>");
    const imp = create.indexOf("Landscape->Import(FGuid::NewGuid()");
    expect(dry).toBeGreaterThan(0);
    expect(spawn).toBeGreaterThan(dry);
    expect(imp).toBeGreaterThan(spawn);
    for (const check of [
      "IsPlaySessionInProgress()",
      "FApp::CanEverRender()",
      "EMCPErrorCode::NameCollision",
      "LandscapeCreateResolveLayout(",
      "LandscapeCreateLoadGrid(Params, TEXT(\"heights\")",
      "ALandscapeProxy::VisibilityLayer)",
    ]) {
      const at = create.indexOf(check);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(dry);
    }
    // merged, then read back against what was sent
    const merge = create.indexOf("Landscape->ForceLayersFullUpdate()");
    const back = create.indexOf("EditData.GetHeightData(");
    expect(merge).toBeGreaterThan(imp);
    expect(back).toBeGreaterThan(merge);
    expect(create).not.toContain("SaveLoadedAsset");
    expect(create).not.toContain("SaveCurrentLevel");
  });

  test("create inputs: exact-fit layouts only, the engine's section values, little-endian files", () => {
    const src = code(INPUTS_CPP);
    expect(src).toContain("FLandscapeConfig::SubsectionSizeQuadsValues");
    expect(src).toContain("FLandscapeConfig::NumSectionValues");
    expect(src).toContain("(Width - 1) % C == 0 && (Height - 1) % C == 0");
    expect(src).toContain("((uint32)Bytes[(int32)(2 * i + 1)] << 8)");
    expect(src).toContain("FPaths::IsRelative(Path)");
  });

  test("delete: the invalid-guid refusal precedes every destroy; registration verified afterwards", () => {
    const guard = del.indexOf("!Named->GetLandscapeGuid().IsValid()");
    const dry = del.indexOf("FMCPCommonUtils::ParseDryRun(Params)");
    const destroy = del.indexOf("World->EditorDestroyActor(");
    const verify = del.indexOf("P->bIsRegisteredWithSubsystem");
    expect(guard).toBeGreaterThan(0);
    expect(dry).toBeGreaterThan(guard);
    expect(destroy).toBeGreaterThan(dry);
    expect(verify).toBeGreaterThan(destroy);
    expect(del.indexOf("IsInEditLevelInstance()")).toBeLessThan(dry);
    expect(del.indexOf("IsPartitionedWorld()")).toBeLessThan(dry);
    expect(del).not.toContain("->Destroy(");
  });
});
