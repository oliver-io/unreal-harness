/**
 * navigation_inspect / navigation_project_point / navigation_find_path and the
 * bp_set_component_property dry run — the server half, plus a source contract over
 * the C++ (which cannot be compiled or run here).
 *
 * Why the navigation tools exist: from Python every navigation query is a static
 * call on `unreal.NavigationSystemV1`, and while PIE runs a static call raises an
 * engine ensure (the editor's script-execution hook asks the class default object
 * for its world). Three consumer passes needed "project this point / is there a
 * complete path / where is the navmesh" during PIE and had no safe way to ask.
 *
 * Pinned here:
 *   1. the three tools are registered, read-only, not PIE-blocked, not dry-run-gated;
 *   2. the wire shape (objects for vectors, `world`, optional keys omitted);
 *   3. a plugin below protocol 5 is refused (feature_disabled), nothing sent;
 *   4. the C++ dispatches exactly these commands on the world's own nav system
 *      INSTANCE — never through the static Blueprint library;
 *   5. bp_set_component_property sends dry_run, left both dry-run blocklists, and
 *      the C++ previews BEFORE the call that creates an override — and (GAP-103) the
 *      preview constructs no UObject: it writes a scratch copy of the leaf value.
 *
 * No editor: a mock bridge on a loopback port.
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

const registry = buildRegistry();
const NAV_TOOLS = ["navigation_inspect", "navigation_project_point", "navigation_find_path"];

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
        socket.write(JSON.stringify({ status: "success", result: { ok: true } }) + terminator);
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

describe("navigation tools: registry", () => {
  test("three read-only tools that run during PIE and need no dry run", () => {
    for (const name of NAV_TOOLS) {
      const def = registry.get(name)!;
      expect(def).toBeDefined();
      expect(def.domain).toBe("navigation");
      expect(def.command).toBe(name);
      expect(def.annotations?.readOnlyHint).toBe(true);
      expect(isPieBlocked(name)).toBe(false);
      expect(DRY_RUN_UNSUPPORTED.has(name)).toBe(false);
      // A read: the dry-run gate does not add a (refusing) dry_run field.
      expect("dry_run" in def.input.shape).toBe(false);
      expect(def.description).toContain("world_type");
    }
  });

  test("the schemas refuse a pose that cannot be read, before anything is sent", () => {
    const project = registry.get("navigation_project_point") as ToolDef;
    expect(validateToolArgs(project, { points: [] }).ok).toBe(false);
    expect(validateToolArgs(project, { points: [{ x: 1, y: 2 }] }).ok).toBe(false);
    expect(validateToolArgs(project, { points: [[1, 2, 3]] }).ok).toBe(false);
    expect(validateToolArgs(project, { points: [{ x: 1, y: 2, z: 3 }], world: "moon" }).ok).toBe(false);
    expect(validateToolArgs(project, { points: [{ x: 1, y: 2, z: 3 }] }).ok).toBe(true);
    const path = registry.get("navigation_find_path") as ToolDef;
    expect(validateToolArgs(path, { start: { x: 0, y: 0, z: 0 } }).ok).toBe(false);
    expect(validateToolArgs(path, { start: { x: 0, y: 0, z: 0 }, end: { x: 1, y: 0, z: 0 } }).ok).toBe(true);
  });
});

describe("navigation tools: wire", () => {
  test("vectors go as {x,y,z} objects; world defaults to auto; optional keys are omitted", async () => {
    bridge = startBridge(5);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);

    expect((await runTool("navigation_inspect", {}, conn)).status).toBe("success");
    await runTool("navigation_project_point", { points: [{ x: 1, y: 2, z: 3 }] }, conn);
    await runTool(
      "navigation_project_point",
      { points: [{ x: 1, y: 2, z: 3 }], extent: { x: 5, y: 5, z: 50 }, agent: "Humanoid", world: "pie" },
      conn,
    );
    await runTool(
      "navigation_find_path",
      { start: { x: 0, y: 0, z: 0 }, end: { x: 100, y: 0, z: 0 }, allow_partial: false },
      conn,
    );

    expect(bridge.received.map((m) => m.type)).toEqual([
      "navigation_inspect",
      "navigation_project_point",
      "navigation_project_point",
      "navigation_find_path",
    ]);
    expect(bridge.received[0]!.params).toEqual({ world: "auto" });
    expect(bridge.received[1]!.params).toEqual({ points: [{ x: 1, y: 2, z: 3 }], world: "auto" });
    expect(bridge.received[2]!.params).toEqual({
      points: [{ x: 1, y: 2, z: 3 }],
      extent: { x: 5, y: 5, z: 50 },
      agent: "Humanoid",
      world: "pie",
    });
    expect(bridge.received[3]!.params).toEqual({
      start: { x: 0, y: 0, z: 0 },
      end: { x: 100, y: 0, z: 0 },
      allow_partial: false,
      require_navigable_end: true,
      include_points: true,
      world: "auto",
    });
  });

  test("a plugin below protocol 5 is refused with feature_disabled and nothing is sent", async () => {
    bridge = startBridge(4);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    for (const [name, args] of [
      ["navigation_inspect", {}],
      ["navigation_project_point", { points: [{ x: 1, y: 2, z: 3 }] }],
      ["navigation_find_path", { start: { x: 0, y: 0, z: 0 }, end: { x: 1, y: 0, z: 0 } }],
    ] as const) {
      const env = await runTool(name, args, conn);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("feature_disabled");
      expect(env.error).toContain("needs 5");
    }
    expect(bridge.received.length).toBe(0);
    expect(PLUGIN_PROTOCOL.navigationQueries).toBe(5);
  });
});

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("navigation tools: C++ source contract", () => {
  // The handler is split across two files (dispatch + inspect, and the two queries).
  const NAV_FILES = ["MCPNavigationCommands.cpp", "MCPNavigationCommands_Queries.cpp"];
  const NAV_CPP = NAV_FILES.map((file) => read("Private", "Commands", file)).join("\n");
  const BRIDGE_CPP = read("Private", "MCPBridge.cpp");

  test("the bridge dispatches exactly the three commands to the navigation handler", () => {
    for (const name of NAV_TOOLS) {
      expect(BRIDGE_CPP).toContain(`CommandType == TEXT("${name}")`);
      expect(NAV_CPP).toContain(`CommandType == TEXT("${name}")`);
    }
    expect(BRIDGE_CPP).toContain("NavigationCommands->HandleCommand(CommandType, Params)");
    expect(BRIDGE_CPP).toContain("NavigationCommands = MakeShared<FMCPNavigationCommands>();");
    expect(readFileSync(join(PLUGIN, "UnrealMCP.Build.cs"), "utf8")).toContain('"NavigationSystem"');
    // Repo rule: no .cpp over 600 lines (docs/USAGE.md §3.4).
    for (const file of NAV_FILES) {
      expect(read("Private", "Commands", file).split("\n").length).toBeLessThanOrEqual(600);
    }
  });

  test("queries run on the resolved world's own navigation system instance, never the static library", () => {
    const src = code(NAV_CPP);
    expect(src).toContain("FNavigationSystem::GetCurrent<UNavigationSystemV1>(World)");
    expect(src).toContain("NavSys->ProjectPointToNavigation(");
    expect(src).toContain("NavSys->FindPathSync(");
    // The static, world-context Blueprint entry points are what break during PIE.
    for (const banned of ["K2_ProjectPointToNavigation", "FindPathToLocationSynchronously", "GetNavigationSystem("]) {
      expect(src).not.toContain(banned);
    }
    // Read-only: no nav data is created, nothing is rebuilt.
    expect(src).not.toContain("FNavigationSystem::Create");
    expect(src).not.toContain("NavSys->Build(");
    expect(src).not.toContain("RebuildAll");
    expect(src.match(/GetDefaultNavDataInstance\(/g)!.length).toBe(
      src.match(/GetDefaultNavDataInstance\(FNavigationSystem::DontCreate\)/g)!.length,
    );
  });

  test("the result fields the descriptions promise are the ones the handlers write", () => {
    const fields: Record<string, string[]> = {
      navigation_inspect: [
        "has_navigation_system", "has_navmesh", "build_in_progress", "default_nav_data", "nav_data",
        "agent_name", "agent_radius", "agent_height", "default_query_extent", "tile_count", "has_geometry",
        "bounds_volumes", "supported_agents", "world_type", "world_name", "net_mode",
      ],
      navigation_project_point: [
        "on_navmesh", "location", "distance", "vertical_offset", "on_navmesh_count", "off_navmesh_count",
        "extent_used", "nav_data", "agent_name",
      ],
      navigation_find_path: [
        "path_found", "is_complete", "is_partial", "length", "cost", "point_count", "points",
        "points_truncated", "path_end", "path_end_to_goal_distance", "straight_distance",
        "start_on_navmesh", "end_on_navmesh", "start_projected", "end_projected", "query_result",
        "search_reached_limit",
      ],
    };
    for (const [tool, names] of Object.entries(fields)) {
      const description = registry.get(tool)!.description;
      for (const field of names) {
        expect(description).toContain(field);
        expect(NAV_CPP).toContain(`TEXT("${field}")`);
      }
    }
    // The path verdict values.
    for (const verdict of ["complete", "partial", "none"]) {
      expect(NAV_CPP).toContain(`TEXT("${verdict}")`);
      expect(registry.get("navigation_find_path")!.description).toContain(`"${verdict}"`);
    }
    // The batch limit is the same on both sides.
    expect(Number(NAV_CPP.match(/constexpr int32 MaxProjectPoints = (\d+);/)![1])).toBe(20000);
    expect(registry.get("navigation_project_point")!.description).toContain("20000");
  });
});

describe("bp_set_component_property dry_run", () => {
  const BP_CPP = read("Private", "Commands", "MCPBlueprintCommands.cpp");
  const UTILS_CPP = read("Private", "Commands", "MCPCommonUtils.cpp");
  const PREVIEW_CPP = read("Private", "Commands", "MCPBlueprintComponentPreview.cpp");

  test("dry_run reaches the editor (it used to be refused before anything was sent)", async () => {
    bridge = startBridge(5);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const args = { blueprint_name: "BP_X", component_name: "Mesh", property: "BoundsScale", value: 2 };
    await runTool("bp_set_component_property", { ...args, dry_run: true }, conn);
    await runTool("bp_set_component_property", args, conn);
    expect(bridge.received[0]!.params).toEqual({ ...args, dry_run: true });
    expect(bridge.received[1]!.params.dry_run).toBe(false);
    expect(DRY_RUN_UNSUPPORTED.has("bp_set_component_property")).toBe(false);
  });

  test("the C++ blocklist dropped it too, and the handler previews before it can create an override", () => {
    const list = UTILS_CPP.slice(UTILS_CPP.indexOf("bool FMCPCommonUtils::IsBlockedFromDryRun"));
    const body = code(list.slice(0, list.indexOf("\n}\n")));
    expect(body).not.toContain('TEXT("bp_set_component_property")');

    const handler = BP_CPP.slice(BP_CPP.indexOf("FMCPBlueprintCommands::HandleSetComponentProperty("));
    const preview = handler.indexOf("MCPBlueprintComponentTemplates::PreviewPropertyWrite(");
    const acquire = handler.indexOf("MCPBlueprintComponentTemplates::AcquireEditableTemplate(");
    const dryRun = handler.indexOf("FMCPCommonUtils::ParseDryRun(Params)");
    expect(dryRun).toBeGreaterThan(0);
    expect(preview).toBeGreaterThan(dryRun);
    expect(acquire).toBeGreaterThan(preview);
    for (const field of [
      "origin", "inherited", "has_override", "would_create_override", "write_target", "before", "after",
      "would_change", "properties_changed", "template_path", "source_template_path",
    ]) {
      expect(handler).toContain(`TEXT("${field}")`);
      expect(registry.get("bp_set_component_property")!.description).toContain(field);
    }
  });

  test("GAP-103: the preview constructs no UObject — it writes a scratch copy of the leaf VALUE", () => {
    // Duplicating the effective template crashed the editor for an override template:
    // the copy kept RF_InheritableComponentTemplate with the transient package as its
    // outer, and the engine's deferred-initializer path did
    // Cast<UClass>(GetOuter())->GetSuperClass() on the null cast.
    const src = code(PREVIEW_CPP);
    for (const banned of [
      "DuplicateObject", "StaticDuplicateObject", "NewObject", "StaticConstructObject",
      "GetTransientPackage", "SetObjectPropertyByPath(", "AcquireEditableTemplate",
      "MarkBlueprintAsModified", "->Modify()",
    ]) {
      expect(src).not.toContain(banned);
    }
    expect(src).toContain("FDefaultConstructedPropertyElement Scratch(Ref.Leaf);");
    expect(src).toContain("Ref.Leaf->CopyCompleteValue(ScratchPtr, Ref.ValuePtr);");
    // Both leaf dispatches of SetObjectPropertyByPath, on the scratch value only.
    expect(src).toContain("FMCPCommonUtils::SetPropertyValueFromJson(Ref.Leaf, ScratchPtr, Ref.OwnerObject, Value, OutError)");
    expect(src).toContain("FJsonObjectConverter::JsonValueToUProperty(Value, Ref.Leaf, ScratchPtr, 0, 0)");
    expect(src).not.toMatch(/SetPropertyValueFromJson\([^)]*Ref\.ValuePtr/);
    expect(src).not.toMatch(/JsonValueToUProperty\([^)]*Ref\.ValuePtr/);
    // The leaves-the-template refusal happens before any scratch value exists.
    const leaves = src.indexOf("if (bLeavesTemplate)");
    const scratch = src.indexOf("FDefaultConstructedPropertyElement");
    expect(leaves).toBeGreaterThan(0);
    expect(scratch).toBeGreaterThan(leaves);
  });

  test("GAP-104: a real write with a bad path or value is refused before Modify() can dirty the package", () => {
    const handler = BP_CPP.slice(BP_CPP.indexOf("FMCPBlueprintCommands::HandleSetComponentProperty("));
    const body = code(handler.slice(0, handler.indexOf("\n}\n")));
    const dryRunEnd = body.indexOf("return Wrapped;");
    const check = body.indexOf("PreviewPropertyWrite(", dryRunEnd);
    const rejected = body.indexOf("Check.bRejected", dryRunEnd);
    const acquire = body.indexOf("AcquireEditableTemplate(");
    const modify = body.indexOf("Template->Modify()");
    expect(dryRunEnd).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(dryRunEnd);
    expect(rejected).toBeGreaterThan(check);
    expect(acquire).toBeGreaterThan(rejected);
    expect(modify).toBeGreaterThan(acquire);
    // bRejected is set only on the path walk and the two value conversions.
    const src = code(PREVIEW_CPP);
    expect(src.split("OutPreview.bRejected = true;").length - 1).toBe(3);
    expect(read("Public", "Commands", "MCPBlueprintComponentTemplates.h")).toContain("bool bRejected = false;");
  });

  test("GAP-103: SetObjectProperty and the preview share one per-type conversion", () => {
    const wrapper = UTILS_CPP.slice(UTILS_CPP.indexOf("bool FMCPCommonUtils::SetObjectProperty("));
    const body = code(wrapper.slice(0, wrapper.indexOf("\n}\n")));
    expect(body).toContain(
      "return SetPropertyValueFromJson(Property, Property->ContainerPtrToValuePtr<void>(Object), Object, Value, OutErrorMessage);",
    );
    expect(body).not.toContain("FBoolProperty");
    const valueCpp = code(read("Private", "Commands", "MCPCommonUtils_PropertyValue.cpp"));
    expect(valueCpp).toContain("bool FMCPCommonUtils::SetPropertyValueFromJson(");
    // Value-address based: nothing in the conversion reaches back into a container object.
    expect(valueCpp).not.toContain("_InContainer(");
    for (const kind of ["FBoolProperty", "FTextProperty", "FNameProperty", "FEnumProperty", "FStructProperty", "FObjectPropertyBase"]) {
      expect(valueCpp).toContain(kind);
    }
    expect(read("Public", "Commands", "MCPCommonUtils.h")).toContain("static bool SetPropertyValueFromJson(");
  });
});
