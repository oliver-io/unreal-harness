/**
 * Regenerate `tests/harness/tool_schemas.json` — the tool→kwargs reference the
 * pytest suite documents against — from the live tool registry. No server and no
 * editor needed.
 *
 *   bun run src/server/scripts/gen-tool-schemas.ts           # write the file
 *   bun run src/server/scripts/gen-tool-schemas.ts --check   # exit 1 if it is stale
 *
 * Run it after adding a tool or changing any tool's input schema;
 * `test/advertised-schema.test.ts` fails until you do.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { renderToolArgsSnapshot } from "../src/registry/snapshot.ts";

const target = join(import.meta.dir, "../../../tests/harness/tool_schemas.json");
const rendered = renderToolArgsSnapshot(buildRegistry());

if (process.argv.includes("--check")) {
  let current = "";
  try {
    current = readFileSync(target, "utf8").replace(/\r\n/g, "\n");
  } catch {
    /* missing file == stale */
  }
  if (current !== rendered) {
    console.error(`stale: ${target}\nregenerate with: bun run src/server/scripts/gen-tool-schemas.ts`);
    process.exit(1);
  }
  console.log(`up to date: ${target}`);
} else {
  writeFileSync(target, rendered, "utf8");
  console.log(`wrote ${target} (${Object.keys(JSON.parse(rendered)).length} tools)`);
}
