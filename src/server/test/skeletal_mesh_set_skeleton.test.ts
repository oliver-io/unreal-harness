/**
 * anim_skeletal_mesh_set_skeleton (GAP-135, plugin protocol 15). Pinned without an editor:
 *   1. registry: a PIE-blocked mutator with a native dry_run (not on the unsupported list);
 *   2. wire: the four params go to the bridge with their defaults (dry_run/save false);
 *   3. the protocol gate: below plugin protocol 15 the tool is refused, nothing sent;
 *   4. the C++ source contract: dispatched by the bridge and the skeletal-mesh handler,
 *      the gate (strict check + USkeleton::IsCompatibleMesh) runs before ParseDryRun, the
 *      Skeleton is never merged into, and only the mesh is saved.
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

const NAME = "anim_skeletal_mesh_set_skeleton";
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
        socket.write(JSON.stringify({ status: "success", result: { changed: false } }) + terminator);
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

async function runTool(raw: Record<string, unknown>, conn: UnrealConnection): Promise<any> {
  const def = registry.get(NAME) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

const ARGS = { mesh_path: "/Game/Outfits/SKM_Shirt", skeleton_path: "/Game/Outfits/SK_Body" };

describe("anim_skeletal_mesh_set_skeleton: registry", () => {
  test("a PIE-blocked mutator with a native dry_run", () => {
    const def = registry.get(NAME)!;
    expect(def).toBeDefined();
    expect(def.domain).toBe("anim");
    expect(def.command).toBe(NAME);
    expect(def.annotations?.readOnlyHint).not.toBe(true);
    expect(isPieBlocked(NAME)).toBe(true);
    expect(DRY_RUN_UNSUPPORTED.has(NAME)).toBe(false);
    expect("dry_run" in def.input.shape).toBe(true);
  });

  test("both paths are required; unknown keys are refused", () => {
    const def = registry.get(NAME) as ToolDef;
    expect(validateToolArgs(def, { mesh_path: "/Game/A" }).ok).toBe(false);
    expect(validateToolArgs(def, { skeleton_path: "/Game/B" }).ok).toBe(false);
    expect(validateToolArgs(def, { mesh_path: "", skeleton_path: "/Game/B" }).ok).toBe(false);
    expect(validateToolArgs(def, { ...ARGS, path: "/Game/A" }).ok).toBe(false);
    expect(validateToolArgs(def, ARGS).ok).toBe(true);
  });
});

describe("anim_skeletal_mesh_set_skeleton: wire", () => {
  test("params are forwarded with dry_run and save defaulting to false", async () => {
    bridge = startBridge(15);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    expect((await runTool(ARGS, conn)).status).toBe("success");
    expect((await runTool({ ...ARGS, dry_run: true }, conn)).status).toBe("success");
    expect((await runTool({ ...ARGS, save: true }, conn)).status).toBe("success");
    expect(bridge.received.map((m) => m.type)).toEqual([NAME, NAME, NAME]);
    expect(bridge.received[0]!.params).toEqual({ ...ARGS, dry_run: false, save: false });
    expect(bridge.received[1]!.params).toEqual({ ...ARGS, dry_run: true, save: false });
    expect(bridge.received[2]!.params).toEqual({ ...ARGS, dry_run: false, save: true });
  });

  test("a plugin below protocol 15 is refused with feature_disabled and nothing is sent", async () => {
    bridge = startBridge(14);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const env = await runTool({ ...ARGS, dry_run: true }, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("feature_disabled");
    expect(env.error).toContain("needs 15");
    expect(bridge.received.length).toBe(0);
    expect(PLUGIN_PROTOCOL.skeletalMeshSetSkeleton).toBe(15);
  });
});

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("anim_skeletal_mesh_set_skeleton: C++ source contract", () => {
  const HANDLER = read("Private", "Commands", "MCPSkeletalMeshCommands_SetSkeleton.cpp");
  const src = code(HANDLER);

  test("dispatched by the bridge and the skeletal-mesh handler; PIE-blocked; protocol >= 15", () => {
    expect(read("Private", "MCPBridge.cpp")).toContain(`CommandType == TEXT("${NAME}")`);
    expect(read("Private", "Commands", "MCPSkeletalMeshCommands.cpp")).toContain(`CommandType == TEXT("${NAME}")`);
    expect(read("Private", "Commands", "MCPCommonUtils.cpp")).toContain(`TEXT("${NAME}")`);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.skeletalMeshSetSkeleton);
    expect(HANDLER.split("\n").length).toBeLessThanOrEqual(600);
  });

  test("the gate runs both checks before the dry-run branch; the Skeleton is never merged into", () => {
    const gate = src.indexOf("SetSkeletonRunGate(Mesh, Skeleton, Gate)");
    const dry = src.indexOf("FMCPCommonUtils::ParseDryRun(Params)");
    const set = src.indexOf("Mesh->SetSkeleton(Skeleton)");
    expect(gate).toBeGreaterThan(0);
    expect(dry).toBeGreaterThan(gate);
    expect(set).toBeGreaterThan(dry);
    // `code()` strips the /*bDoParentChainCheck=*/ annotation.
    expect(src).toContain("Skeleton->IsCompatibleMesh(Mesh, true)");
    expect(src).toContain("SkelRef.FindRawBoneIndex(Bone)");
    for (const banned of ["MergeBonesToBoneTree", "MergeAllBonesToBoneTree", "RecreateBoneTree", "Skeleton->Modify", "SaveLoadedAsset(Skeleton"]) {
      expect(src).not.toContain(banned);
    }
    expect(src).toContain("UEditorAssetLibrary::SaveLoadedAsset(Mesh,");
  });
});
