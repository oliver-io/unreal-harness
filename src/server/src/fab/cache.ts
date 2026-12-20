/**
 * The harness's own Fab download cache — where fab_remote_download installs packs (through the
 * editor's Fab plugin) and where fab_add_to_project finds them when the launcher has no copy.
 *
 * Layout: `<cache>/<title-slug>-<uid8>/Content/**` (the launcher's FabLibrary layout) plus a
 * `.mcpfab.json` marker the editor writes only after every manifest file is on disk. A folder
 * without the marker is a partial or failed download: never used as a source, never written
 * over (fab_remote_download refuses a non-empty destination).
 *
 * The cache is ours, not the launcher's: it must not lie inside the launcher's data directory
 * (whose login/browser data the fab tools never read).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isWithin, resolveLauncherDir, type ReadPolicy } from "./records.ts";

export const CACHE_DIR_ENV = "UNREAL_MCP_FAB_CACHE_DIR";
export const MARKER = ".mcpfab.json";
export const MARKER_SCHEMA = "mcp.fab.cache.v1";

/** The cache directory (it need not exist yet), or an error. */
export function resolveCacheDir(): { dir: string } | { error: string } {
  const override = process.env[CACHE_DIR_ENV]?.trim();
  const dir = override
    ? resolve(override)
    : process.platform === "win32" && process.env.LOCALAPPDATA
      ? resolve(process.env.LOCALAPPDATA, "UnrealMCP", "FabLibrary")
      : resolve(homedir(), ".unreal-mcp", "FabLibrary");
  const launcher = resolveLauncherDir();
  if ("dir" in launcher && (isWithin(dir, launcher.dir) || isWithin(launcher.dir, dir))) {
    return {
      error: `The Fab download cache '${dir}' overlaps the launcher's data directory; set ${CACHE_DIR_ENV} to a folder of its own.`,
    };
  }
  return { dir };
}

/** Read policy for scanning packs in the harness cache (Path A's scanner enforces it). */
export function cachePolicy(cacheDir: string): ReadPolicy {
  // launcherDir is only consulted for the three launcher record files; none lives here.
  return { launcherDir: join(cacheDir, ".no-launcher"), libraryRoots: [cacheDir] };
}

/** `<slug>-<uid8>`: ASCII letters/digits/_ from the title (≤48), then the uid's first 8. */
export function cacheFolderName(title: string, uid: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "pack";
  return `${slug}-${uid.slice(0, 8).toLowerCase()}`;
}

export interface CachedPack {
  dir: string;
  folder: string;
  uid: string;
  title: string;
  assetId: string | null;
  artifactId: string | null;
  buildVersion: string | null;
  engineVersions: string[];
  files: number;
  completedAt: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Parse one folder's marker; null if absent or not ours. */
export function readMarker(dir: string): CachedPack | null {
  const p = join(dir, MARKER);
  if (!existsSync(p)) return null;
  let m: unknown;
  try {
    m = JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
  if (typeof m !== "object" || m === null) return null;
  const o = m as Record<string, unknown>;
  if (o.schema !== MARKER_SCHEMA || !str(o.listing_uid)) return null;
  return {
    dir,
    folder: dir.split(/[\\/]/).pop()!,
    uid: str(o.listing_uid)!.toLowerCase(),
    title: str(o.title) ?? "",
    assetId: str(o.asset_id),
    artifactId: str(o.artifact_id),
    buildVersion: str(o.build_version),
    engineVersions: Array.isArray(o.engine_versions) ? o.engine_versions.filter((e): e is string => typeof e === "string") : [],
    files: Array.isArray(o.files) ? o.files.length : 0,
    completedAt: str(o.completed_at),
  };
}

/** Every folder in the cache: complete packs (with marker) and partial folders (without). */
export function scanCache(cacheDir: string): { packs: CachedPack[]; partial: string[] } {
  const packs: CachedPack[] = [];
  const partial: string[] = [];
  if (!existsSync(cacheDir)) return { packs, partial };
  for (const name of readdirSync(cacheDir)) {
    const dir = join(cacheDir, name);
    if (!statSync(dir).isDirectory()) continue;
    const pack = readMarker(dir);
    if (pack) packs.push(pack);
    else partial.push(dir);
  }
  return { packs, partial };
}

/** Complete cached packs whose listing uid equals `id` or starts with it (≥8 chars). */
export function findCached(cacheDir: string, id: string): CachedPack[] {
  const q = id.trim().toLowerCase();
  if (q.length < 8) return [];
  return scanCache(cacheDir).packs.filter((p) => p.uid === q || p.uid.startsWith(q));
}

