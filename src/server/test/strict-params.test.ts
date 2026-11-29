/**
 * Strict parameter validation, pinned end to end.
 *
 * The defect class this guards against: a tool call carrying a parameter the tool
 * does not declare. Zod's default for an object is to STRIP undeclared keys, so
 * `asset_save { asset_path: "…" }` (the real key is `asset_paths`) reached the
 * handler as `{}` — "no paths" — and saved every dirty package, an unsaved level
 * with temporary actors included.
 *
 * Invariants:
 *   1. An undeclared parameter is an `invalid_params` error that names the key and
 *      the closest declared key — for EVERY registered tool, at every nesting
 *      level, through all three dispatch paths (protocol, catalog_call, code mode).
 *   2. A type mismatch or a missing required parameter fails the same way.
 *   3. Nothing reaches the bridge when validation fails.
 *   4. No tool reads "act on everything" out of a missing argument: asset_save,
 *      asset_fixup_redirectors and physics_set_body_collision need it spelled out.
 *   5. A new parameter that changes what happens is refused, not ignored, when the
 *      connected editor plugin is too old to understand it.
 *
 * No editor: tools run against a recording fake connection, or (for the protocol
 * path) against a dead bridge port — a rejected call never dials it.
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { buildRegistry } from "../src/register.ts";
import {
  closestKeys,
  editDistance,
  findUnknownParams,
  validateToolArgs,
} from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { startTestClient } from "./harness/mcpClient.ts";

const registry = buildRegistry();

/** A connection that records what would have gone to the editor. */
function fakeConn(opts: { protocol?: number } = {}) {
  const sent: { command: string; params: Record<string, unknown> }[] = [];
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      if (command === "mcp_status") {
        const result: Record<string, unknown> = { ready: true };
        if (opts.protocol !== undefined) result.protocol = opts.protocol;
        return { status: "success", result };
      }
      sent.push({ command, params });
      return { status: "success", result: { echoed: command } };
    },
  };
  return { conn, sent };
}

/** Validate + dispatch exactly as the server does; returns the envelope. */
async function run(
  name: string,
  raw: Record<string, unknown>,
  conn: ReturnType<typeof fakeConn>["conn"],
  sessionId = "S",
): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  const ctx = { conn, sessionId } as unknown as ToolContext;
  return def.handler(checked.args as never, ctx);
}

describe("edit-distance suggestions", () => {
  test("editDistance counts single-character edits", () => {
    expect(editDistance("asset_path", "asset_paths")).toBe(1);
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("same", "same")).toBe(0);
  });

  test("closestKeys ranks the nearest declared key first and drops far ones", () => {
    expect(closestKeys("asset_path", ["asset_paths", "all_dirty", "dry_run"])).toEqual(["asset_paths"]);
    expect(closestKeys("dryrun", ["asset_paths", "all_dirty", "dry_run"])[0]).toBe("dry_run");
    expect(closestKeys("zzzzzz", ["asset_paths", "all_dirty"])).toEqual([]);
    // containment counts when the edit distance does not: `path` ↔ `asset_path`
    expect(closestKeys("path", ["asset_path", "force"])).toEqual(["asset_path"]);
  });
});

describe("findUnknownParams walks the whole value", () => {
  const schema = z.object({
    name: z.string(),
    location: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional(),
    items: z.array(z.object({ path: z.string(), settings: z.object({ srgb: z.boolean() }).optional() })).default([]),
    bag: z.record(z.string(), z.unknown()).optional(),
    open: z.object({ id: z.string() }).passthrough().optional(),
    either: z.union([z.string(), z.object({ tag: z.string() })]).optional(),
  });

  test("a clean value has no unknown keys", () => {
    expect(
      findUnknownParams(schema, {
        name: "a",
        location: { x: 1, y: 2, z: 3 },
        items: [{ path: "p", settings: { srgb: true } }],
      }),
    ).toEqual([]);
  });

  test("top-level, nested-object and array-item keys are all reported with their path", () => {
    const found = findUnknownParams(schema, {
      name: "a",
      nmae: "typo",
      location: { x: 1, y: 2, z: 3, w: 4 },
      items: [{ path: "p" }, { path: "q", setings: {} }],
    });
    expect(found.map((u) => u.path).sort()).toEqual(["items[1].setings", "location.w", "nmae"]);
    expect(found.find((u) => u.path === "nmae")?.suggestions).toEqual(["name"]);
    expect(found.find((u) => u.path === "items[1].setings")?.suggestions).toEqual(["settings"]);
  });

  test("explicitly open-ended schemas accept arbitrary keys", () => {
    expect(
      findUnknownParams(schema, {
        name: "a",
        bag: { anything: 1, goes: { here: true } }, // z.record
        open: { id: "1", extra: "kept" }, // .passthrough()
      }),
    ).toEqual([]);
  });

  test("a union is judged against the alternative the value satisfies", () => {
    expect(findUnknownParams(schema, { name: "a", either: "plain string" })).toEqual([]);
    expect(findUnknownParams(schema, { name: "a", either: { tag: "t" } })).toEqual([]);
    expect(findUnknownParams(schema, { name: "a", either: { tag: "t", tga: "x" } }).map((u) => u.path)).toEqual([
      "either.tga",
    ]);
  });
});

describe("every tool rejects an undeclared parameter", () => {
  test("no registered tool strips an unknown top-level key", () => {
    const lenient: string[] = [];
    for (const def of registry.all()) {
      const checked = validateToolArgs(def, { __not_a_real_parameter__: 1 });
      if (checked.ok || checked.error.error_code !== "invalid_params") lenient.push(def.name);
    }
    expect(lenient).toEqual([]);
    expect(registry.size()).toBeGreaterThan(250); // the sweep covered the real surface
  });

  test("the error names the unknown key, the closest valid key, and the full valid set", () => {
    const checked = validateToolArgs(registry.get("asset_save")!, { asset_path: "/Game/Foo" });
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.error.status).toBe("error");
    expect(checked.error.error_code).toBe("invalid_params");
    expect(checked.error.error).toContain("'asset_path'");
    expect(checked.error.error).toContain("did you mean 'asset_paths'");
    const result = checked.error.result as any;
    expect(result.unknown_params).toEqual([{ path: "asset_path", suggestions: ["asset_paths"] }]);
    expect(result.valid_params).toContain("asset_paths");
    expect(result.valid_params).toContain("all_dirty");
  });

  test("a type mismatch is invalid_params naming the parameter", () => {
    const checked = validateToolArgs(registry.get("asset_save")!, { asset_paths: "/Game/Foo" });
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.error.error_code).toBe("invalid_params");
    expect(checked.error.error).toContain("'asset_paths'");
  });

  test("a missing required parameter is invalid_params naming it", () => {
    const checked = validateToolArgs(registry.get("asset_fixup_redirectors")!, {});
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.error.error_code).toBe("invalid_params");
    expect(checked.error.error).toContain("missing required parameter 'directory_path'");
  });

  test("a nested unknown key is rejected on a real tool", () => {
    const checked = validateToolArgs(registry.get("actor_spawn")!, {
      class_path: "/Script/Engine.PointLight",
      location: { x: 0, y: 0, z: 0, w: 1 },
    });
    expect(checked.ok).toBe(false);
    if (checked.ok) return;
    expect(checked.error.error).toContain("'location.w'");
  });

  test("valid arguments pass, with defaults applied and aliases folded", () => {
    const save = validateToolArgs(registry.get("asset_save")!, { asset_paths: ["/Game/Foo"] });
    expect(save.ok).toBe(true);
    if (save.ok) expect(save.args).toEqual({ asset_paths: ["/Game/Foo"], all_dirty: false, include_maps: true, dry_run: false });
    // `path` is a declared alias of asset_path on asset_delete: accepted, and folded.
    const del = validateToolArgs(registry.get("asset_delete")!, { path: "/Game/Foo" });
    expect(del.ok).toBe(true);
    if (del.ok) {
      expect(del.args.asset_path).toBe("/Game/Foo");
      expect("path" in del.args).toBe(false);
    }
  });
});

describe("all three dispatch paths enforce it", () => {
  test("MCP protocol path: rejected before any bridge traffic", async () => {
    const client = await startTestClient();
    try {
      // The bridge port is dead in unit runs: a call that got past validation
      // would come back as a connection error, not invalid_params.
      const env: any = await client.call("asset_save", { asset_path: "/Game/Foo" });
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("invalid_params");
      expect(env.error).toContain("did you mean 'asset_paths'");
    } finally {
      await client.close();
    }
  });

  test("catalog_call path", async () => {
    const client = await startTestClient();
    try {
      const env: any = await client.call("catalog_call", {
        name: "asset_save",
        params: { asset_path: "/Game/Foo" },
      });
      expect(env.error_code).toBe("invalid_params");
      expect(env.error).toContain("'asset_path'");
    } finally {
      await client.close();
    }
  });

  test("code-mode path", async () => {
    const client = await startTestClient("code");
    try {
      const env: any = await client.call("code_run", {
        code: `return await unreal.asset_save({ asset_path: "/Game/Foo" });`,
        timeout_ms: 10000,
      });
      expect(env.status).toBe("error");
      expect(env.error).toContain("Unknown parameter");
      expect(env.error).toContain("'asset_paths'");
    } finally {
      await client.close();
    }
  });
});

describe("no tool reads 'everything' out of a missing argument", () => {
  test("asset_save with no paths is refused and sends nothing", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    const env = await run("asset_save", {}, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("invalid_argument");
    expect(env.error).toContain("Nothing was saved");
    expect(sent).toEqual([]);
  });

  test("asset_save with an empty list is refused too", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    const env = await run("asset_save", { asset_paths: [] }, conn);
    expect(env.error_code).toBe("invalid_argument");
    expect(sent).toEqual([]);
  });

  test("asset_save with paths forwards exactly those paths", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    const env = await run("asset_save", { asset_paths: ["/Game/A", "/Game/B"] }, conn);
    expect(env.status).toBe("success");
    expect(sent).toEqual([
      { command: "asset_save", params: { asset_paths: ["/Game/A", "/Game/B"], dry_run: false } },
    ]);
  });

  test("saving everything must be asked for by name", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    await run("asset_save", { all_dirty: true }, conn);
    expect(sent).toEqual([
      { command: "asset_save", params: { asset_paths: [], dry_run: false, all_dirty: true, include_maps: true } },
    ]);
  });

  test("asset_save refuses asset_paths together with all_dirty", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    const env = await run("asset_save", { asset_paths: ["/Game/A"], all_dirty: true }, conn);
    expect(env.error_code).toBe("invalid_argument");
    expect(sent).toEqual([]);
  });

  test("asset_save dry_run forwards the preview flag", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    await run("asset_save", { all_dirty: true, dry_run: true }, conn);
    expect(sent[0]?.params).toEqual({ asset_paths: [], dry_run: true, all_dirty: true, include_maps: true });
  });

  test("asset_fixup_redirectors has no default folder", () => {
    const schema: any = registry.inputJsonSchema("asset_fixup_redirectors");
    expect(schema.required).toContain("directory_path");
    expect(schema.properties.directory_path.default).toBeUndefined();
  });

  test("physics_set_body_collision needs body_names or all_bodies", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    const none = await run("physics_set_body_collision", { path: "/Game/P.P" }, conn);
    expect(none.error_code).toBe("invalid_argument");
    expect(none.error).toContain("Nothing was changed");
    const both = await run("physics_set_body_collision", { path: "/Game/P.P", body_names: ["Head"], all_bodies: true }, conn);
    expect(both.error_code).toBe("invalid_argument");
    expect(sent).toEqual([]);

    await run("physics_set_body_collision", { path: "/Game/P.P", body_names: ["Head"] }, conn);
    await run("physics_set_body_collision", { path: "/Game/P.P", all_bodies: true }, conn);
    expect(sent.map((s) => s.params)).toEqual([
      { path: "/Game/P.P", collision_enabled: "QueryAndPhysics", save: true, body_names: ["Head"] },
      { path: "/Game/P.P", collision_enabled: "QueryAndPhysics", save: true },
    ]);
  });
});

describe("a new parameter is refused, not ignored, by an older editor plugin", () => {
  test("actor_spawn world:'pie' — old plugin: feature_disabled, nothing sent", async () => {
    const { conn, sent } = fakeConn(); // no `protocol` field = a pre-protocol plugin binary
    const env = await run("actor_spawn", { class_path: "/Script/Engine.PointLight", world: "pie" }, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("feature_disabled");
    expect(env.error).toContain("needs a newer editor plugin");
    expect(sent).toEqual([]);
  });

  test("actor_spawn world:'pie' — current plugin: forwarded", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    await run("actor_spawn", { class_path: "/Script/Engine.PointLight", world: "pie" }, conn);
    expect(sent).toEqual([
      { command: "actor_spawn", params: { class: "/Script/Engine.PointLight", dry_run: false, world: "pie" } },
    ]);
  });

  test("actor_spawn without world sends no world key (the plugin then notes an editor-world spawn during PIE)", async () => {
    const { conn, sent } = fakeConn(); // works against an old plugin, unchanged
    await run("actor_spawn", { class_path: "/Script/Engine.PointLight" }, conn);
    expect(sent).toEqual([
      { command: "actor_spawn", params: { class: "/Script/Engine.PointLight", dry_run: false } },
    ]);
  });

  test("actor_spawn rejects a world outside the closed set", () => {
    const checked = validateToolArgs(registry.get("actor_spawn")!, { class_path: "X", world: "game" });
    expect(checked.ok).toBe(false);
  });

  test("pie_send_keystrokes game_only — old plugin refuses before sending the key", async () => {
    const { conn, sent } = fakeConn();
    const env = await run(
      "pie_send_keystrokes",
      { actions: [{ key: "Escape", event_type: "pressed" }], game_only: true },
      conn,
    );
    expect(env.error_code).toBe("feature_disabled");
    expect(sent).toEqual([]);
  });

  test("pie_send_keystrokes game_only — current plugin gets the flag on every event", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    await run(
      "pie_send_keystrokes",
      {
        actions: [
          { key: "Escape", event_type: "pressed" },
          { key: "Escape", event_type: "released" },
        ],
        game_only: true,
      },
      conn,
    );
    expect(sent.map((s) => s.params.game_only)).toEqual([true, true]);
    // ...and without it the key is absent, so default behaviour is byte-identical.
    const plain = fakeConn({ protocol: 2 });
    await run("pie_send_keystrokes", { actions: [{ key: "W", event_type: "pressed" }] }, plain.conn);
    expect("game_only" in plain.sent[0]!.params).toBe(false);
  });

  test("editor_python_run session — old plugin refuses; current plugin forwards it", async () => {
    const old = fakeConn();
    const refused = await run("editor_python_run", { source: "x = 1", session: "work" }, old.conn);
    expect(refused.error_code).toBe("feature_disabled");
    expect(old.sent).toEqual([]);

    const cur = fakeConn({ protocol: 2 });
    await run("editor_python_run", { source: "x = 1", session: "work", reset_session: true }, cur.conn);
    await run("editor_python_run", { source: "print(1)" }, cur.conn);
    expect(cur.sent.map((s) => s.params)).toEqual([
      { source: "x = 1", session: "work", reset_session: true },
      { source: "print(1)" }, // no session = per-call isolation, unchanged wire shape
    ]);
  });

  test("editor_python_run rejects a session name that is not a plain token", () => {
    const checked = validateToolArgs(registry.get("editor_python_run")!, { source: "x", session: "a b;c" });
    expect(checked.ok).toBe(false);
  });

  test("bp_inspect graph_guid / node_guid — old plugin refuses; current plugin forwards", async () => {
    const old = fakeConn();
    const refused = await run("bp_inspect", { blueprint_path: "/Game/BP", node_guid: "ABCD" }, old.conn);
    expect(refused.error_code).toBe("feature_disabled");
    expect(old.sent).toEqual([]);

    const cur = fakeConn({ protocol: 2 });
    await run("bp_inspect", { blueprint_path: "/Game/BP", graph_guid: "ABCD" }, cur.conn);
    expect(cur.sent[0]?.params.graph_guid).toBe("ABCD");
    // By name (the common case) needs no plugin check and works against any plugin.
    const byName = fakeConn();
    await run("bp_inspect", { blueprint_path: "/Game/BP", graph_name: "Split Tree " }, byName.conn);
    expect(byName.sent[0]?.params.graph_name).toBe("Split Tree "); // trailing space preserved
  });

  test("editor_modal_dismiss needs exactly one selector", async () => {
    const { conn, sent } = fakeConn({ protocol: 2 });
    expect((await run("editor_modal_dismiss", {}, conn)).error_code).toBe("invalid_argument");
    expect((await run("editor_modal_dismiss", { button: "Cancel", close: true }, conn)).error_code).toBe(
      "invalid_argument",
    );
    expect(sent).toEqual([]);
    await run("editor_modal_dismiss", { button: "Cancel" }, conn);
    await run("editor_modal_dismiss", { close: true }, conn);
    await run("editor_modal_dismiss", { button_index: 0 }, conn);
    expect(sent.map((s) => s.params)).toEqual([{ button: "Cancel" }, { close: true }, { button_index: 0 }]);
  });
});
