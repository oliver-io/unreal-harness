/**
 * Asset selection — always derived from the LIVE project via `asset_list`, then
 * narrowed client-side. Nothing is hardcoded; the caller scopes with flags.
 */

import type { Mcp } from "./mcp.ts";

export interface Asset {
  path: string;
  class: string;
  name?: string;
}

export interface Selector {
  dir: string; // directory_path for asset_list
  cls: string; // class_filter (server-side), e.g. "Blueprint"
  recursive: boolean;
  filter?: string; // client-side substring on name/path (case-insensitive)
  paths?: string[]; // client-side whitelist of exact paths (suffix-insensitive)
}

const stem = (p: string): string => p.split(".")[0]!; // /Game/X.X -> /Game/X

/** `asset_list` page size (the tool's maximum) and a hard stop on the page loop. */
const LIST_PAGE_LIMIT = 1000;
const MAX_LIST_PAGES = 10_000;

export async function selectAssets(mcp: Mcp, sel: Selector): Promise<Asset[]> {
  // asset_list is paginated (cursor/limit → next_cursor): walk every page. A
  // server that predates pagination ignores cursor/limit, returns everything
  // and no next_cursor, so the loop ends after one call either way.
  let assets: Asset[] = [];
  let cursor = 0;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const res = await mcp.call("asset_list", {
      directory_path: sel.dir,
      recursive: sel.recursive,
      class_filter: sel.cls,
      cursor,
      limit: LIST_PAGE_LIMIT,
    });
    for (const a of res?.assets ?? []) {
      assets.push({ path: a.path, class: a.class, name: a.name });
    }
    const next = res?.next_cursor;
    if (typeof next !== "number" || next <= cursor) break;
    cursor = next;
  }

  if (sel.filter) {
    const f = sel.filter.toLowerCase();
    assets = assets.filter(
      (a) => a.path.toLowerCase().includes(f) || (a.name ?? "").toLowerCase().includes(f),
    );
  }
  if (sel.paths && sel.paths.length) {
    const wanted = new Set(sel.paths.map(stem));
    assets = assets.filter((a) => wanted.has(stem(a.path)));
  }
  return assets;
}
