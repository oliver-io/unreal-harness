/**
 * The dry-run contract, pinned end to end.
 *
 * The defect class this guards against: a mutator that neither implements
 * `dry_run` nor refuses it. Before the gate, `dry_run: true` sent to such a tool
 * was stripped by Zod (the schema did not declare it) and the call was APPLIED.
 *
 * Invariants:
 *   1. Every state-changing tool EITHER natively supports dry_run (declares it in
 *      its schema) OR is disclosed as unsupported in `bridge/gates.ts` — never
 *      neither, never both.
 *   2. An unsupported tool refuses `dry_run: true` server-side, before any bridge
 *      traffic, through all three dispatch paths (direct, catalog_call, protocol).
 *   3. A tool that declares native dry_run really has a C++ handler that reads the
 *      flag (`ParseDryRun`) — so adding `dry_run` to a schema without handler
 *      support fails here instead of silently applying.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import {
  DRY_RUN_UNSUPPORTED,
  DRY_RUN_UNSUPPORTED_LOCAL,
  isDryRunUnsupported,
} from "../src/bridge/gates.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import { startTestClient } from "./harness/mcpClient.ts";

const registry = buildRegistry();
const META_DOMAINS = new Set(["core", "catalog", "code", "result"]);

/** State-changing tools the contract covers. */
const mutators = registry
  .all()
  .filter((d) => !META_DOMAINS.has(d.domain) && !d.annotations?.readOnlyHint);

/** Native support = the tool's OWN schema declares dry_run (the gate, when it
 *  adds the "unsupported" field, also stamps `dryRunUnsupported`). */
const isNative = (d: ToolDef) => "dry_run" in d.input.shape && !d.annotations?.dryRunUnsupported;

describe("dry-run contract: disclosure ↔ schema", () => {
  test("every mutator is native XOR disclosed-unsupported (no silent appliers)", () => {
    const neither = mutators.filter((d) => !isNative(d) && !isDryRunUnsupported(d.name)).map((d) => d.name);
    const both = mutators.filter((d) => isNative(d) && isDryRunUnsupported(d.name)).map((d) => d.name);
    // `neither`: add real dry-run support (schema field + C++ ParseDryRun branch),
    // or list the tool in BOTH IsBlockedFromDryRun (C++) and DRY_RUN_UNSUPPORTED.
    // `both`: support shipped — remove the entry from both blocklists.
    expect({ neither: neither.sort(), both: both.sort() }).toEqual({ neither: [], both: [] });
  });

  test("the sanity floor: the contract covers a real surface", () => {
    expect(mutators.length).toBeGreaterThan(150);
    expect(mutators.filter(isNative).length).toBeGreaterThan(40);
  });

  test("disclosure sets never name a read-only tool", () => {
    const readOnly = [...DRY_RUN_UNSUPPORTED, ...DRY_RUN_UNSUPPORTED_LOCAL].filter(
      (n) => registry.get(n)?.annotations?.readOnlyHint,
    );
    expect(readOnly).toEqual([]);
  });

  test("the LOCAL set is exactly the unsupported custom-handler mutators the C++ list does not carry", () => {
    // (A few custom-handler tools — the pie_record_* lifecycle — forward to a
    // same-named wire command that IS in the C++ blocklist; those stay in the
    // C++-mirrored DRY_RUN_UNSUPPORTED, pinned by gate-error-parity.test.ts.)
    const expected = mutators
      .filter((d) => !isNative(d) && d.command === undefined && !DRY_RUN_UNSUPPORTED.has(d.name))
      .map((d) => d.name)
      .sort();
    expect([...DRY_RUN_UNSUPPORTED_LOCAL].sort()).toEqual(expected);
    // No overlap between the two sets.
    expect([...DRY_RUN_UNSUPPORTED_LOCAL].filter((n) => DRY_RUN_UNSUPPORTED.has(n))).toEqual([]);
  });

  test("the previously-silent tools are now accounted for", () => {
    // bp_add_component / bp_set_component_transform gained real support…
    expect(isNative(registry.get("bp_add_component")!)).toBe(true);
    expect(isNative(registry.get("bp_set_component_transform")!)).toBe(true);
    expect(isDryRunUnsupported("bp_add_component")).toBe(false);
    // …bp_set_component_property followed (GAP-101: a preview on a throwaway copy of
    // the template — origin, would_create_override, before → after)…
    expect(isNative(registry.get("bp_set_component_property")!)).toBe(true);
    expect(isDryRunUnsupported("bp_set_component_property")).toBe(false);
    // …the rest of the audit is disclosed.
    for (const name of ["bp_compile", "bp_reparent", "bp_set_default_value", "statetree_node_add", "material_create"]) {
      expect(isDryRunUnsupported(name)).toBe(true);
    }
  });
});

describe("dry-run gate: an unsupported tool refuses instead of applying", () => {
  /** A connection that records every command and fails the test if reached. */
  function recordingCtx() {
    const sent: { command: string; params: Record<string, unknown> }[] = [];
    const ctx = {
      conn: {
        sendCommand: async (command: string, params: Record<string, unknown>) => {
          sent.push({ command, params });
          return { status: "success", result: {} };
        },
      },
    } as unknown as ToolContext;
    return { ctx, sent };
  }

  test("dry_run:true → dry_run_unsupported, nothing sent to the bridge", async () => {
    for (const name of ["bp_compile", "widget_create", "statetree_node_add", "anim_montage_create"]) {
      const def = registry.get(name)!;
      const { ctx, sent } = recordingCtx();
      // The schema must ACCEPT the flag (not strip it) for the refusal to be reachable.
      const parsed = def.input.safeParse({ ...minimalArgs(def), dry_run: true });
      expect(parsed.success).toBe(true);
      const env = (await def.handler(parsed.data as never, ctx)) as Record<string, unknown>;
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("dry_run_unsupported");
      expect(sent).toEqual([]);
    }
  });

  test("without dry_run the call is forwarded and the wire payload carries no dry_run key", async () => {
    const def = registry.get("bp_compile")!;
    for (const flag of [undefined, false]) {
      const { ctx, sent } = recordingCtx();
      const args: Record<string, unknown> = { blueprint_name: "/Game/X" };
      if (flag !== undefined) args.dry_run = flag;
      await def.handler(def.input.parse(args) as never, ctx);
      expect(sent.length).toBe(1);
      expect(sent[0]!.command).toBe("bp_compile");
      expect("dry_run" in sent[0]!.params).toBe(false);
    }
  });

  test("a natively-supporting tool still forwards dry_run to the bridge", async () => {
    const def = registry.get("bp_add_component")!;
    const { ctx, sent } = recordingCtx();
    await def.handler(
      def.input.parse({
        blueprint_name: "/Game/X",
        component_type: "StaticMeshComponent",
        component_name: "Body",
        dry_run: true,
      }) as never,
      ctx,
    );
    expect(sent.length).toBe(1);
    expect(sent[0]!.params.dry_run).toBe(true);
    // Empty transform defaults are NOT forwarded (the handler would apply a zero vector).
    expect("scale" in sent[0]!.params).toBe(false);
    expect("location" in sent[0]!.params).toBe(false);
  });

  test("read-only tools are not gated", () => {
    expect("dry_run" in registry.get("bp_read")!.input.shape).toBe(false);
  });

  test("refused through the real MCP protocol path and through catalog_call", async () => {
    // Never reaches the bridge, so this needs no editor — and must not touch one.
    const c = await startTestClient("full");
    try {
      const direct = await c.call("bp_compile", { blueprint_name: "/Game/__MCPTest__/DryRunGate_DoesNotExist", dry_run: true });
      expect(direct.status).toBe("error");
      expect(direct.error_code).toBe("dry_run_unsupported");

      const viaCatalog = await c.call("catalog_call", {
        name: "bp_compile",
        params: { blueprint_name: "/Game/__MCPTest__/DryRunGate_DoesNotExist", dry_run: true },
      });
      expect(viaCatalog.status).toBe("error");
      expect(viaCatalog.error_code).toBe("dry_run_unsupported");

      const desc = await c.call("catalog_describe", { name: "bp_compile" });
      const result = desc.result as { annotations: { dryRunUnsupported: boolean } };
      expect(result.annotations.dryRunUnsupported).toBe(true);
      const supported = await c.call("catalog_describe", { name: "bp_add_component" });
      expect((supported.result as { annotations: { dryRunUnsupported: boolean } }).annotations.dryRunUnsupported).toBe(false);
    } finally {
      await c.close();
    }
  });
});

/** Smallest argument object that satisfies a tool's required string fields. */
function minimalArgs(def: ToolDef): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(def.input.shape)) {
    if (key === "dry_run") continue;
    if (!(schema as { isOptional: () => boolean }).isOptional()) {
      const probe = (schema as { safeParse: (v: unknown) => { success: boolean } });
      for (const candidate of ["/Game/X", 0, false, [], {}]) {
        if (probe.safeParse(candidate).success) {
          out[key] = candidate;
          break;
        }
      }
    }
  }
  return out;
}

// ── 3. native dry_run ⇒ the C++ handler reads the flag ───────────────────────

const CPP_ROOT = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP/Private");

function cppSources(): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".cpp")) out.set(p, readFileSync(p, "utf8"));
    }
  };
  walk(CPP_ROOT);
  return out;
}

const SOURCES = cppSources();
const DRY_RUN_READ = /ParseDryRun\s*\(|TEXT\("dry_run"\)/;

/** Body of the first definition `…::<fn>(…) {…}` found in any source, by brace matching. */
function functionBody(fn: string): string | undefined {
  const head = new RegExp(`::${fn}\\s*\\(`, "g");
  for (const src of SOURCES.values()) {
    for (let m = head.exec(src); m; m = head.exec(src)) {
      // A definition has `)` … `{` with no `;` in between; a call has `;` first.
      let i = m.index + m[0].length;
      let depth = 1;
      while (i < src.length && depth > 0) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")") depth--;
        i++;
      }
      const rest = src.slice(i, i + 200);
      const brace = rest.search(/[{;]/);
      if (brace < 0 || rest[brace] !== "{") continue;
      const start = i + brace;
      let d = 0;
      for (let j = start; j < src.length; j++) {
        if (src[j] === "{") d++;
        else if (src[j] === "}" && --d === 0) return src.slice(start, j + 1);
      }
    }
  }
  return undefined;
}

/** Does the handler dispatched for `wire` (or a function it calls, two levels deep) read dry_run? */
function handlerReadsDryRun(wire: string): boolean | "unresolved" {
  const dispatch = new RegExp(`TEXT\\("${wire}"\\)[\\s\\S]{0,400}?(?:return|ResultJson\\s*=)\\s+(?:[\\w:]+(?:->|\\.|::))*(\\w+)\\s*\\(`, "g");
  const seen = new Set<string>();
  let frontier: string[] = [];
  for (const src of SOURCES.values()) {
    for (let m = dispatch.exec(src); m; m = dispatch.exec(src)) frontier.push(m[1]!);
  }
  if (frontier.length === 0) return "unresolved";
  for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const fn of frontier) {
      if (seen.has(fn)) continue;
      seen.add(fn);
      const body = functionBody(fn);
      if (!body) continue;
      if (DRY_RUN_READ.test(body)) return true;
      for (const call of body.matchAll(/(?:::|->|\.)\s*(\w+)\s*\(\s*Params\b/g)) next.push(call[1]!);
    }
    frontier = next;
  }
  return false;
}

describe("dry-run contract: native support is real in C++", () => {
  test("every bridge tool that declares dry_run has a handler that reads it", () => {
    const missing: string[] = [];
    const unresolved: string[] = [];
    for (const def of mutators.filter((d) => isNative(d) && d.command !== undefined)) {
      const verdict = handlerReadsDryRun(def.command!);
      if (verdict === "unresolved") unresolved.push(def.name);
      else if (!verdict) missing.push(def.name);
    }
    // `missing`: the schema advertises dry_run but the handler never reads it — a
    // dry_run:true call would APPLY. Implement the branch or drop the field and
    // blocklist the tool. `unresolved`: the dispatch line for the wire command was
    // not found by this scan — check the handler by hand and fix the scan.
    expect({ missing: missing.sort(), unresolved: unresolved.sort() }).toEqual({ missing: [], unresolved: [] });
  });
});
