/**
 * Fab library records left on disk by the Epic Games Launcher (the "EGL v2" launcher,
 * `%LOCALAPPDATA%\com.epicgames.eglv2` on Windows) — read-only access plus the path policy
 * that keeps every read inside the four places the `fab_*` tools may look at.
 *
 * Local only: nothing here opens a socket, and nothing here reads launcher login state.
 * The launcher directory also holds the owner's sign-in data (auth/, api.json, device.json,
 * the embedded browser profile, settings, the account cache). Those are NEVER read: the
 * policy is an allowlist, not a denylist —
 *   - `<launcher>/fab.jsonl`               per-listing library / download record
 *   - `<launcher>/fab/placements.jsonl`    one record per copy of a pack (library or project)
 *   - `<launcher>/download/queue.json`     the launcher's download queue
 *   - the FabLibrary download cache        `<launcher>/FabLibrary/**`, plus any library folder a
 *                                          `kind: "library"` placement names OUTSIDE the
 *                                          launcher directory (a relocated library)
 * Anything else under the launcher directory is refused before it is opened.
 *
 * Record shapes are the launcher's own (observed, not documented by Epic); every field is
 * read defensively and an unknown shape degrades to "absent", never to a crash.
 *
 * Nothing in this module writes. The launcher's files are never modified.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

// ── Launcher directory ─────────────────────────────────────────────────────────

/** Env override for the launcher data directory (tests, non-default installs, macOS). */
export const LAUNCHER_DIR_ENV = "UNREAL_MCP_FAB_LAUNCHER_DIR";

/**
 * The launcher data directory, or null with a reason. `UNREAL_MCP_FAB_LAUNCHER_DIR` wins;
 * otherwise the Windows default `%LOCALAPPDATA%\com.epicgames.eglv2`. There is no built-in
 * default for other platforms (the layout there has not been observed).
 */
export function resolveLauncherDir(): { dir: string } | { error: string } {
  const override = process.env[LAUNCHER_DIR_ENV]?.trim();
  if (override) return { dir: resolve(override) };
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return { dir: resolve(process.env.LOCALAPPDATA, "com.epicgames.eglv2") };
  }
  return {
    error:
      `No launcher data directory: set ${LAUNCHER_DIR_ENV} (only the Windows default ` +
      "%LOCALAPPDATA%\\com.epicgames.eglv2 is built in).",
  };
}

// ── Path helpers ───────────────────────────────────────────────────────────────

/** Normalise a launcher-recorded path (mixed `/` and `\`) to this platform's separator. */
export function normPath(p: string): string {
  return resolve(p.replace(/[\\/]+/g, sep));
}

/** Case-insensitive on Windows (NTFS default), exact elsewhere. */
function key(p: string): string {
  const n = normPath(p);
  return process.platform === "win32" ? n.toLowerCase() : n;
}

export function samePath(a: string, b: string): boolean {
  return key(a) === key(b);
}

/** True iff `child` is `root` or lies beneath it (lexically, after normalisation). */
export function isWithin(child: string, root: string): boolean {
  const rel = relative(key(root), key(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// ── Read policy ────────────────────────────────────────────────────────────────

export interface ReadPolicy {
  launcherDir: string;
  /** Library roots a pack folder may sit in (FabLibrary + relocated library folders). */
  libraryRoots: string[];
}

export const launcherFiles = (dir: string) => ({
  library: join(dir, "fab.jsonl"),
  placements: join(dir, "fab", "placements.jsonl"),
  queue: join(dir, "download", "queue.json"),
  fabLibrary: join(dir, "FabLibrary"),
});

/** Thrown when a path falls outside the allowlist. Carries no file content. */
export class PathRefused extends Error {}

/**
 * Throw {@link PathRefused} unless `p` is one of the three record files or lies in a
 * library root. Called before every read; the check is lexical AND (for paths that exist)
 * on the real path, so a junction inside FabLibrary cannot lead back into the launcher's
 * private folders.
 */
export function assertReadable(policy: ReadPolicy, p: string): void {
  const files = launcherFiles(policy.launcherDir);
  const candidates = [normPath(p)];
  if (existsSync(p)) candidates.push(realpathSync.native(p));
  for (const c of candidates) {
    const isRecordFile =
      samePath(c, files.library) || samePath(c, files.placements) || samePath(c, files.queue);
    if (isRecordFile) continue;
    const inLibrary = policy.libraryRoots.some((root) => isWithin(c, root));
    if (!inLibrary) {
      throw new PathRefused(
        `refused to read '${c}': the fab tools read only fab.jsonl, fab/placements.jsonl, ` +
          "download/queue.json and the FabLibrary download folder",
      );
    }
  }
}

/** Library roots: FabLibrary, plus relocated library folders OUTSIDE the launcher dir. */
export function libraryRootsFrom(launcherDir: string, placements: Placement[]): string[] {
  const roots = [launcherFiles(launcherDir).fabLibrary];
  for (const p of placements) {
    if (p.targetKind !== "library" || !p.targetPath) continue;
    // A library folder inside the launcher dir other than FabLibrary is not trusted.
    if (isWithin(p.targetPath, launcherDir)) continue;
    if (!roots.some((r) => samePath(r, p.targetPath))) roots.push(normPath(p.targetPath));
  }
  return roots;
}

// ── Record types ───────────────────────────────────────────────────────────────

export interface LibraryDownload {
  format: string;
  quality: string | null;
  path: string | null;
  complete: boolean;
  cacheSize: number | null;
  downloadedAt: number | null;
  artifactId: string | null;
  buildVersion: string | null;
  buildCompatibility: string[];
}

export interface LibraryListing {
  uid: string;
  title: string;
  listingType: string | null;
  category: string | null;
  distributionMethod: string | null;
  compatibility: string[];
  thumbnailUrl: string | null;
  writtenAt: string | null;
  downloads: LibraryDownload[];
}

export interface PlacementFile {
  path: string;
  bytes: number;
}

export interface Placement {
  id: string | null;
  listingUid: string;
  title: string | null;
  assetFormat: string | null;
  artifactId: string | null;
  buildVersion: string | null;
  kind: string | null;
  targetKind: string | null;
  targetPath: string;
  root: string | null;
  files: PlacementFile[];
  installedAt: string | null;
  origin: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const rec = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Parse a JSONL file into its object lines; malformed lines are counted, not thrown. */
function readJsonl(policy: ReadPolicy, path: string): { rows: Record<string, unknown>[]; bad: number } {
  assertReadable(policy, path);
  if (!existsSync(path)) return { rows: [], bad: 0 };
  const rows: Record<string, unknown>[] = [];
  let bad = 0;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = rec(JSON.parse(line));
      if (r) rows.push(r);
      else bad++;
    } catch {
      bad++;
    }
  }
  return { rows, bad };
}

function toDownload(v: unknown): LibraryDownload | null {
  const d = rec(v);
  if (!d) return null;
  return {
    format: str(d.format) ?? "",
    quality: str(d.quality),
    path: str(d.path),
    complete: d.complete === true,
    cacheSize: num(d.cache_size),
    downloadedAt: num(d.downloaded_at),
    artifactId: str(d.artifact_id),
    buildVersion: str(d.build_version),
    buildCompatibility: strArr(d.build_compatibility),
  };
}

/**
 * The library as the launcher last recorded it: `fab.jsonl` folded to the newest record
 * per listing uid (newest `writtenAt`; a tie goes to the later line). The header line
 * (no `uid`) is skipped. The record carries the owner's account ids — they are dropped
 * here and never returned. So is the listing's raw store JSON.
 */
export function readLibrary(policy: ReadPolicy): { listings: LibraryListing[]; malformedLines: number } {
  const { rows, bad } = readJsonl(policy, launcherFiles(policy.launcherDir).library);
  const byUid = new Map<string, LibraryListing>();
  for (const r of rows) {
    const uid = str(r.uid);
    if (!uid) continue; // header line
    const listing: LibraryListing = {
      uid,
      title: str(r.title) ?? uid,
      listingType: str(r.listing_type),
      category: str(r.category),
      distributionMethod: str(r.distribution_method),
      compatibility: strArr(r.compatibility),
      thumbnailUrl: str(r.thumbnail_url),
      writtenAt: str(r.writtenAt),
      downloads: (Array.isArray(r.downloads) ? r.downloads : [])
        .map(toDownload)
        .filter((d): d is LibraryDownload => d !== null),
    };
    const prev = byUid.get(uid);
    if (!prev || (listing.writtenAt ?? "") >= (prev.writtenAt ?? "")) byUid.set(uid, listing);
  }
  const listings = [...byUid.values()].sort((a, b) => a.title.localeCompare(b.title));
  return { listings, malformedLines: bad };
}

/** Every placement record (header skipped). The account id is dropped. */
export function readPlacements(policy: ReadPolicy): { placements: Placement[]; malformedLines: number } {
  const { rows, bad } = readJsonl(policy, launcherFiles(policy.launcherDir).placements);
  const placements: Placement[] = [];
  for (const r of rows) {
    const listingUid = str(r.listingUid);
    const target = rec(r.target);
    const targetPath = target ? str(target.path) : null;
    if (!listingUid || !targetPath) continue; // header line or unknown shape
    placements.push({
      id: str(r.id),
      listingUid,
      title: str(r.title),
      assetFormat: str(r.assetFormat),
      artifactId: str(r.artifactId),
      buildVersion: str(r.buildVersion),
      kind: str(r.kind),
      targetKind: target ? str(target.kind) : null,
      targetPath,
      root: str(r.root),
      files: (Array.isArray(r.files) ? r.files : []).flatMap((f) => {
        const o = rec(f);
        const path = o ? str(o.path) : null;
        const bytes = o ? num(o.bytes) : null;
        return path !== null && bytes !== null ? [{ path, bytes }] : [];
      }),
      installedAt: str(r.installedAt) ?? str(r.writtenAt),
      origin: str(r.origin),
    });
  }
  return { placements, malformedLines: bad };
}

/** Operations in the launcher's download queue that mention `uid` anywhere (shape unknown). */
export function readQueueFor(policy: ReadPolicy, uid: string): { queued: unknown[]; present: boolean } {
  const path = launcherFiles(policy.launcherDir).queue;
  assertReadable(policy, path);
  if (!existsSync(path)) return { queued: [], present: false };
  try {
    const q = rec(JSON.parse(readFileSync(path, "utf8")));
    const ops = q && Array.isArray(q.operations) ? q.operations : [];
    return { queued: ops.filter((op) => JSON.stringify(op).includes(uid)), present: true };
  } catch {
    return { queued: [], present: true };
  }
}

/** Load everything the tools need, with the policy built from the placements. */
export function loadLauncherState(launcherDir: string): {
  policy: ReadPolicy;
  listings: LibraryListing[];
  placements: Placement[];
  malformedLines: number;
  recordsPresent: { library: boolean; placements: boolean };
} {
  const files = launcherFiles(launcherDir);
  // Bootstrap policy: the record files only, until the placements name library roots.
  const boot: ReadPolicy = { launcherDir, libraryRoots: [files.fabLibrary] };
  const p = readPlacements(boot);
  const policy: ReadPolicy = { launcherDir, libraryRoots: libraryRootsFrom(launcherDir, p.placements) };
  const l = readLibrary(policy);
  return {
    policy,
    listings: l.listings,
    placements: p.placements,
    malformedLines: l.malformedLines + p.malformedLines,
    recordsPresent: { library: existsSync(files.library), placements: existsSync(files.placements) },
  };
}

// ── Lookups ────────────────────────────────────────────────────────────────────

/**
 * Find a listing by its full uid or a uid prefix of at least 8 characters (the launcher's
 * cache folders end in the first 8). Ambiguous prefixes return every match.
 */
export function findListing(listings: LibraryListing[], id: string): LibraryListing[] {
  const q = id.trim().toLowerCase();
  if (!q) return [];
  const exact = listings.filter((l) => l.uid.toLowerCase() === q);
  if (exact.length) return exact;
  if (q.length < 8) return [];
  return listings.filter((l) => l.uid.toLowerCase().startsWith(q));
}

/** The Unreal-format download to use: complete first, then the newest. */
export function pickUnrealDownload(listing: LibraryListing): LibraryDownload | null {
  const ue = listing.downloads.filter((d) => d.format === "unreal-engine");
  if (!ue.length) return null;
  return [...ue].sort(
    (a, b) => Number(b.complete) - Number(a.complete) || (b.downloadedAt ?? 0) - (a.downloadedAt ?? 0),
  )[0]!;
}

/** Engine tokens the record lists (`UE_5.7`), download-level first, listing-level as fallback. */
export function compatibilityOf(listing: LibraryListing, dl: LibraryDownload | null): string[] {
  return dl && dl.buildCompatibility.length ? dl.buildCompatibility : listing.compatibility;
}
