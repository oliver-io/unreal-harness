/**
 * Retry-on-connection-drop is granted per tool from an EXPLICIT declaration
 * (`readOnlyHint && idempotentHint` on a `bridgeTool`), never inferred from the
 * tool's name. These tests pin (a) that the declaration is what reaches the
 * transport, and (b) a cross-check that nothing declared retry-safe looks like a
 * mutator — so a wrong annotation on a new tool fails here, not in an editor.
 */

import { describe, expect, test } from "bun:test";
import { buildRegistry } from "../src/register.ts";
import { DRY_RUN_UNSUPPORTED } from "../src/bridge/gates.ts";
import type { ToolContext } from "../src/registry/types.ts";

const registry = buildRegistry();

/** Capture the SendOptions a tool's handler passes to the transport. */
async function sendOptionsOf(name: string, args: Record<string, unknown>) {
  const def = registry.get(name)!;
  let seen: unknown = "not-called";
  const ctx = {
    conn: {
      sendCommand: async (_c: string, _p: unknown, opts?: unknown) => {
        seen = opts;
        return { status: "success", result: {} };
      },
    },
  } as unknown as ToolContext;
  await def.handler(def.input.parse(args) as never, ctx);
  return seen as { idempotent?: boolean } | undefined;
}

describe("read retry: explicit per-tool declaration", () => {
  test("a declared read-only + idempotent bridge tool is sent as idempotent", async () => {
    expect((await sendOptionsOf("bp_read", { blueprint_path: "/Game/X" }))?.idempotent).toBe(true);
    expect((await sendOptionsOf("asset_list", {}))?.idempotent).toBe(true);
    expect((await sendOptionsOf("asset_datatable_read", { table_path: "/Game/DT" }))?.idempotent).toBe(true);
  });

  test("a mutator is never sent as idempotent", async () => {
    expect((await sendOptionsOf("bp_compile", { blueprint_name: "/Game/X" }))?.idempotent).toBe(false);
    expect(
      (await sendOptionsOf("asset_delete", { path: "/Game/X" }).catch(() => ({ idempotent: false })))?.idempotent,
    ).toBe(false);
  });

  test("nothing declared retry-safe looks like a mutator", () => {
    const MUTATION_VERB =
      /_(set|add|remove|create|delete|rename|move|duplicate|import|save|spawn|compile|apply|connect|disconnect|bake|build|start|stop|exec|send|inject|generate|reparent|fixup)(_|$)/;
    const suspicious = registry
      .all()
      .filter((d) => d.command !== undefined)
      .filter((d) => d.annotations?.readOnlyHint === true && d.annotations?.idempotentHint === true)
      .filter((d) => MUTATION_VERB.test(d.name) || DRY_RUN_UNSUPPORTED.has(d.name) || "dry_run" in d.input.shape)
      .map((d) => d.name)
      .sort();
    // A tool listed here is annotated read-only+idempotent (so its dropped
    // connections are RETRIED) yet is named/gated like a mutator. Fix the
    // annotation — or, if it truly is a pure read, rename the exception in here.
    expect(suspicious).toEqual([]);
  });
});

describe("paginated reads forward their paging params", () => {
  async function paramsOf(name: string, args: Record<string, unknown>) {
    const def = registry.get(name)!;
    let seen: Record<string, unknown> = {};
    const ctx = {
      conn: {
        sendCommand: async (_c: string, p: Record<string, unknown>) => {
          seen = p;
          return { status: "success", result: {} };
        },
      },
    } as unknown as ToolContext;
    await def.handler(def.input.parse(args) as never, ctx);
    return seen;
  }

  test("asset_datatable_read: bounded by default; projection and prefix are optional", async () => {
    expect(await paramsOf("asset_datatable_read", { table_path: "/Game/DT" })).toEqual({
      table_path: "/Game/DT",
      cursor: 0,
      limit: 200,
    });
    expect(
      await paramsOf("asset_datatable_read", {
        table_path: "/Game/DT",
        cursor: 400,
        limit: 50,
        row_name_prefix: "sword_",
        columns: [],
      }),
    ).toEqual({ table_path: "/Game/DT", cursor: 400, limit: 50, row_name_prefix: "sword_", columns: [] });
    // Out-of-contract page sizes are rejected by the schema.
    expect(registry.get("asset_datatable_read")!.input.safeParse({ table_path: "/x", limit: 5000 }).success).toBe(false);
  });

  test("asset_list: bounded by default; sub-objects are opt-in", async () => {
    expect(await paramsOf("asset_list", {})).toEqual({
      directory_path: "/Game/",
      recursive: true,
      cursor: 0,
      limit: 200,
    });
    expect((await paramsOf("asset_list", { include_subobjects: true, limit: 1000 })).include_subobjects).toBe(true);
    expect(registry.get("asset_list")!.input.safeParse({ limit: 0 }).success).toBe(false);
  });
});
