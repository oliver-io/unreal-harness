/**
 * One source of truth for tool schemas (GAP-077).
 *
 * A caller can see a tool's schema in three places: the MCP `tools/list`
 * response a client loads at connect time, `catalog_describe`, and the
 * generated pytest reference `tests/harness/tool_schemas.json`. All three must
 * be the registry's own `inputJsonSchema()` — these tests fail the moment any
 * of them is derived differently or left stale.
 *
 * Needs no editor and never touches one: nothing here calls a bridge tool.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { buildRegistry } from "../src/register.ts";
import { advertisedTools, buildServer } from "../src/server.ts";
import { renderToolArgsSnapshot } from "../src/registry/snapshot.ts";

type Surface = "full" | "compact" | "code";

async function connect(surface: Surface) {
  const registry = buildRegistry();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer(registry, { surface });
  await server.connect(serverTransport);
  const client = new Client({ name: "advertised-schema-test", version: "0.0.0" });
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
    listChanged++;
  });
  await client.connect(clientTransport);
  return {
    registry,
    client,
    listChangedCount: () => listChanged,
    close: async () => {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    },
  };
}

function parse(res: unknown): { status?: string; result?: Record<string, unknown> } {
  const content = ((res as { content?: { type: string; text?: string }[] }).content ?? []);
  return JSON.parse(content.find((c) => c.type === "text")?.text ?? "{}");
}

describe("advertised tool schemas derive from the registry", () => {
  for (const surface of ["full", "compact", "code"] as const) {
    test(`tools/list (${surface}) == registry.inputJsonSchema for every tool`, async () => {
      const c = await connect(surface);
      try {
        const { tools } = await c.client.listTools();
        expect(tools.length).toBeGreaterThan(0);
        expect(tools.map((t) => t.name).sort()).toEqual(
          advertisedTools(c.registry, surface).map((t) => t.name).sort(),
        );
        const mismatched: string[] = [];
        for (const tool of tools) {
          const def = c.registry.get(tool.name)!;
          const same =
            JSON.stringify(tool.inputSchema) === JSON.stringify(c.registry.inputJsonSchema(tool.name)) &&
            tool.description === def.description;
          if (!same) mismatched.push(tool.name);
        }
        expect(mismatched).toEqual([]);
      } finally {
        await c.close();
      }
    });
  }

  test("catalog_describe returns the same schema tools/list advertised", async () => {
    const c = await connect("full");
    try {
      const { tools } = await c.client.listTools();
      const mismatched: string[] = [];
      for (const tool of tools) {
        if (tool.name.startsWith("catalog_")) continue; // plumbing describes the others
        const env = parse(await c.client.callTool({ name: "catalog_describe", arguments: { name: tool.name } }));
        if (JSON.stringify(env.result?.inputSchema) !== JSON.stringify(tool.inputSchema)) {
          mismatched.push(tool.name);
        }
      }
      expect(mismatched).toEqual([]);
    } finally {
      await c.close();
    }
  });

  test("the two reported drift cases are advertised correctly", async () => {
    const c = await connect("full");
    try {
      const { tools } = await c.client.listTools();
      const props = (name: string) =>
        Object.keys((tools.find((t) => t.name === name)!.inputSchema as { properties: object }).properties);
      expect(props("bp_add_component")).toContain("dry_run");
      for (const key of ["cursor", "limit", "columns"]) {
        expect(props("asset_datatable_read")).toContain(key);
      }
    } finally {
      await c.close();
    }
  });
});

describe("a client holding a cached tool list is told to refresh it", () => {
  // GAP-122: a client honours tools/list_changed only from a server that declared
  // the capability at initialize. The SDK's McpServer declares it on the first
  // registerTool; pin it so a server rebuilt on the low-level Server cannot drop it.
  test("initialize declares capabilities.tools.listChanged", async () => {
    for (const surface of ["full", "compact", "code"] as const) {
      const c = await connect(surface);
      try {
        expect(c.client.getServerCapabilities()?.tools?.listChanged).toBe(true);
      } finally {
        await c.close();
      }
    }
  });

  test("first tool call without a prior tools/list sends tools/list_changed exactly once", async () => {
    const c = await connect("full");
    try {
      await c.client.callTool({ name: "catalog_domains", arguments: {} });
      await c.client.callTool({ name: "catalog_domains", arguments: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(c.listChangedCount()).toBe(1);
    } finally {
      await c.close();
    }
  });

  test("a client that listed its tools is not nudged", async () => {
    const c = await connect("full");
    try {
      await c.client.listTools();
      await c.client.callTool({ name: "catalog_domains", arguments: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(c.listChangedCount()).toBe(0);
    } finally {
      await c.close();
    }
  });
});

describe("tests/harness/tool_schemas.json is generated, not hand-kept", () => {
  test("the committed snapshot matches the registry", () => {
    const path = join(import.meta.dir, "../../../tests/harness/tool_schemas.json");
    const committed = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
    const rendered = renderToolArgsSnapshot(buildRegistry());
    if (committed !== rendered) {
      throw new Error(
        "tests/harness/tool_schemas.json is stale — a tool was added or a schema changed. " +
          "Regenerate it: bun run src/server/scripts/gen-tool-schemas.ts",
      );
    }
    expect(committed).toBe(rendered);
  });
});
