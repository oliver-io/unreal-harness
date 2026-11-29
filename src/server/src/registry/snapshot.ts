/**
 * The tool→arguments snapshot written to `tests/harness/tool_schemas.json`.
 *
 * That file is the pytest suite's reference for "which kwargs does tool X take"
 * (tool names and argument names differ from the bridge's wire names). It used to
 * be a hand-me-down listing captured off a running server once and never
 * refreshed, so it drifted from the live schemas (missing `dry_run`, missing
 * pagination arguments, duplicate keys). It is now GENERATED from the registry —
 * the same source `tools/list` and `catalog_describe` read — by
 * `scripts/gen-tool-schemas.ts`, and `test/advertised-schema.test.ts` fails when
 * the committed file no longer matches.
 */

import type { ToolRegistry } from "./index.ts";
import { advertisedTools } from "../server.ts";

export interface ToolArgsSnapshot {
  /** Every argument the tool accepts, in schema order. */
  kwargs: string[];
  /** The subset a caller must supply. */
  required: string[];
}

/** Snapshot of the FULL surface (every tool a default server advertises), keyed and sorted by tool name. */
export function toolArgsSnapshot(registry: ToolRegistry): Record<string, ToolArgsSnapshot> {
  const out: Record<string, ToolArgsSnapshot> = {};
  const tools = advertisedTools(registry, "full").sort((a, b) => a.name.localeCompare(b.name));
  for (const tool of tools) {
    const schema = tool.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
    out[tool.name] = {
      kwargs: Object.keys(schema.properties ?? {}),
      required: [...(schema.required ?? [])],
    };
  }
  return out;
}

/** The exact bytes of the snapshot file (LF, trailing newline). */
export function renderToolArgsSnapshot(registry: ToolRegistry): string {
  return JSON.stringify(toolArgsSnapshot(registry), null, 2) + "\n";
}
