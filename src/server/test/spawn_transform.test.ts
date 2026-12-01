/**
 * GAP-118 — `actor_spawn` without `scale` overrode a class's built-in scale. A class
 * whose constructor sets its root mesh to (1,1,0.5) came out of the spawn at (1,1,1).
 *
 * Root cause (plugin, MCPSceneCommands.cpp HandleActorSpawn): the handler parsed an
 * omitted scale as (1,1,1) and called `SetActorScale3D(Scale)` unconditionally after
 * SpawnActor — and likewise `SetActorRotation(FQuat(Rotation))` with an omitted
 * rotation as zero. SpawnActor itself composes the CDO root's relative transform with
 * the spawn transform, so at identity it already keeps the class default; the extra
 * writes clobbered it. The server was correct: it omits unset optionals.
 *
 * The optional-transform contract pinned here:
 *   1. The server never fills a default: an omitted location/rotation/scale is ABSENT
 *      from the wire payload (actor_spawn, actor_set_transform); a passed one is sent
 *      verbatim.
 *   2. The plugin writes scale/rotation after the spawn ONLY when the payload carried
 *      them (C++ is not compiled or run in this suite — its source is read).
 *   3. The sibling spawn paths (legacy spawn_actor, spawn_blueprint_actor) never write
 *      an omitted scale either; actor_set_transform overlays only passed fields.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";

const registry = buildRegistry();

function fakeConn() {
  const sent: { command: string; params: Record<string, unknown> }[] = [];
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      if (command === "mcp_status") return { status: "success", result: { ready: true, protocol: 99 } };
      sent.push({ command, params });
      return { status: "success", result: {} };
    },
  };
  return { conn, sent };
}

async function run(name: string, raw: Record<string, unknown>) {
  const { conn, sent } = fakeConn();
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) throw new Error(`validation failed: ${JSON.stringify(checked.error)}`);
  await def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
  return sent;
}

describe("GAP-118 server: omitted transform parts never reach the wire", () => {
  test("actor_spawn without location/rotation/scale sends none of them", async () => {
    const sent = await run("actor_spawn", { class_path: "/Script/Some.HalfHeightActor" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.command).toBe("actor_spawn");
    const p = sent[0]!.params;
    expect(p.class).toBe("/Script/Some.HalfHeightActor");
    expect("scale" in p).toBe(false);
    expect("rotation" in p).toBe(false);
    expect("location" in p).toBe(false);
  });

  test("actor_spawn dry_run without scale still sends no scale", async () => {
    const sent = await run("actor_spawn", { class_path: "/Script/Some.HalfHeightActor", dry_run: true });
    expect(sent[0]!.params.dry_run).toBe(true);
    expect("scale" in sent[0]!.params).toBe(false);
  });

  test("actor_spawn with only location keeps rotation/scale absent", async () => {
    const sent = await run("actor_spawn", {
      class_path: "/Script/Some.HalfHeightActor",
      location: { x: 1, y: 2, z: 3 },
    });
    const p = sent[0]!.params;
    expect(p.location).toEqual({ x: 1, y: 2, z: 3 });
    expect("rotation" in p).toBe(false);
    expect("scale" in p).toBe(false);
  });

  test("actor_spawn with an explicit scale sends it verbatim (even (1,1,1))", async () => {
    for (const scale of [{ x: 2, y: 2, z: 0.25 }, { x: 1, y: 1, z: 1 }]) {
      const sent = await run("actor_spawn", { class_path: "/Script/Some.HalfHeightActor", scale });
      expect(sent[0]!.params.scale).toEqual(scale);
    }
  });

  test("actor_spawn with an explicit rotation sends it verbatim", async () => {
    const rotation = { pitch: -50, yaw: 30, roll: 0 };
    const sent = await run("actor_spawn", { class_path: "/Script/Some.HalfHeightActor", rotation });
    expect(sent[0]!.params.rotation).toEqual(rotation);
    expect("scale" in sent[0]!.params).toBe(false);
  });

  test("actor_set_transform partial update sends only the passed parts", async () => {
    const sent = await run("actor_set_transform", { name: "A", location: [0, 0, 10] });
    const p = sent[0]!.params;
    expect(p.location).toEqual([0, 0, 10]);
    expect("rotation" in p).toBe(false);
    expect("scale" in p).toBe(false);
  });

  test("actor_spawn's schema documents the class-default contract", () => {
    const def = registry.get("actor_spawn") as ToolDef;
    const shape = (def.input as any).shape;
    expect(shape.scale.description).toContain("class's own root scale");
    expect(shape.rotation.description).toContain("class's own root rotation");
  });
});

const CMDS = join(
  import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP", "Private", "Commands",
);
const read = (f: string) => readFileSync(join(CMDS, f), "utf8");

/** The body of `Class::Fn(` up to the next top-level function definition. */
function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start).toBeGreaterThanOrEqual(0);
  const next = src.indexOf("\nTSharedPtr<FJsonObject> ", start + signature.length);
  return src.slice(start, next < 0 ? undefined : next);
}

/** Strip // comments so a mention in prose is not mistaken for a call. */
const code = (s: string) => s.replace(/\/\/.*$/gm, "");

describe("GAP-118 plugin: only an explicit scale/rotation is written after the spawn", () => {
  test("HandleActorSpawn guards SetActorScale3D / SetActorRotation on presence", () => {
    const fn = code(body(read("MCPSceneCommands.cpp"), "FMCPSceneCommands::HandleActorSpawn("));
    expect(fn).toMatch(/bHasScale\s*=\s*Params->HasField\(TEXT\("scale"\)\)/);
    expect(fn).toMatch(/bHasRotation\s*=\s*Params->HasField\(TEXT\("rotation"\)\)/);
    expect(fn).toMatch(/if \(bHasScale\)\s*\{\s*Spawned->SetActorScale3D\(Scale\);\s*\}/);
    expect(fn).toMatch(/if \(bHasRotation\)\s*\{\s*Spawned->SetActorRotation\(FQuat\(Rotation\)\);\s*\}/);
    // No other (unguarded) post-spawn transform writes.
    expect(fn.match(/SetActorScale3D|SetActorTransform|SetActorRelativeScale3D/g)).toHaveLength(1);
    expect(fn.match(/SetActorRotation/g)).toHaveLength(1);
  });

  test("dry_run reports the class default with *_source when omitted", () => {
    const fn = code(body(read("MCPSceneCommands.cpp"), "FMCPSceneCommands::HandleActorSpawn("));
    expect(fn).toContain('TEXT("scale_source"), TEXT("class_default")');
    expect(fn).toContain('TEXT("rotation_source"), TEXT("class_default")');
    expect(fn).toContain("GetRelativeScale3D()");
  });

  test("legacy spawn_actor writes scale only when passed", () => {
    const fn = code(body(read("MCPEditorCommands.cpp"), "FMCPEditorCommands::HandleSpawnActor("));
    expect(fn).toMatch(/if \(Params->HasField\(TEXT\("scale"\)\)\)\s*\{\s*FTransform Transform/);
  });

  test("spawn_blueprint_actor never writes a scale (SpawnActor keeps the class default)", () => {
    const fn = code(body(read("MCPBlueprintCommands.cpp"), "FMCPBlueprintCommands::HandleSpawnBlueprintActor("));
    expect(fn).not.toMatch(/SetActorScale3D|SetScale3D|SetActorTransform/);
  });

  test("actor_set_transform overlays only the passed fields", () => {
    const fn = code(body(read("MCPEditorCommands.cpp"), "FMCPEditorCommands::HandleSetActorTransform("));
    expect(fn).toMatch(/if \(Params->HasField\(TEXT\("scale"\)\)\)\s*\{\s*NewTransform\.SetScale3D/);
    expect(fn).toMatch(/if \(Params->HasField\(TEXT\("rotation"\)\)\)\s*\{\s*NewTransform\.SetRotation/);
  });
});
