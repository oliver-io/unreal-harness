/**
 * Placing a downloaded Fab pack into an Unreal project the way the launcher's
 * "Add to Project" does, and checking a placement afterwards.
 *
 * What the launcher does (observed by comparing its library and project placement records
 * for the same packs): a plain file copy of `<FabLibrary>/<pack>/Content/**` into
 * `<project>/Content/**`, relative paths kept, and a file that already exists in the project
 * is SKIPPED, never overwritten (packs that ship the same template-map files only place the
 * first copy). Nothing is renamed or moved, so the pack's `/Game/...` references stay valid.
 *
 * This module reproduces that, plus:
 *   - every skip is reported (same size / different size), and the copy uses an exclusive
 *     create, so a file that appears between plan and copy is skipped too, not overwritten;
 *   - a record of what was placed is appended to `<project>/Saved/MCPFab/placements.jsonl`
 *     (Saved/ is the engine's scratch folder and is not source-controlled). The launcher's
 *     own files are never written.
 *
 * Reads of the pack go through the records module's allowlist (`assertReadable`).
 */

import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { constants as fsConst } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
  assertReadable,
  isWithin,
  launcherFiles,
  normPath,
  samePath,
  type LibraryListing,
  type Placement,
  type ReadPolicy,
} from "./records.ts";

// ── Project ────────────────────────────────────────────────────────────────────

/** The project root (param, else UNREAL_PROJECT_ROOT) and its single .uproject. */
export function resolveProject(param: string): { root: string; uproject: string } | { error: string; hint: string } {
  const root = param.trim() || process.env.UNREAL_PROJECT_ROOT?.trim() || "";
  if (!root) {
    return {
      error: "No project root configured.",
      hint: "Pass project_root, or set UNREAL_PROJECT_ROOT to the directory that contains the .uproject.",
    };
  }
  let uprojects: string[] = [];
  try {
    uprojects = readdirSync(root).filter((f) => f.toLowerCase().endsWith(".uproject"));
  } catch {
    /* unreadable / missing → reported below */
  }
  if (uprojects.length !== 1) {
    return {
      error: `Expected exactly one .uproject in '${root}', found ${uprojects.length}.`,
      hint: "Point project_root / UNREAL_PROJECT_ROOT at the directory that contains the project's .uproject.",
    };
  }
  return { root: normPath(root), uproject: join(normPath(root), uprojects[0]!) };
}

/**
 * The project's engine version as `major.minor`, with where it came from:
 * the caller's override, a version-number EngineAssociation in the .uproject, or
 * `<UNREAL_ENGINE_ROOT>/Engine/Build/Build.version` (source-built engines associate by GUID).
 */
export function resolveEngineVersion(
  override: string,
  uproject: string,
): { version: string; source: string } | null {
  const o = override.trim().match(/^(\d+)\.(\d+)/);
  if (o) return { version: `${o[1]}.${o[2]}`, source: "engine_version argument" };
  try {
    const assoc = JSON.parse(readFileSync(uproject, "utf8"))?.EngineAssociation;
    const m = typeof assoc === "string" ? assoc.match(/^(\d+)\.(\d+)/) : null;
    if (m) return { version: `${m[1]}.${m[2]}`, source: ".uproject EngineAssociation" };
  } catch {
    /* fall through */
  }
  const engineRoot = process.env.UNREAL_ENGINE_ROOT?.trim();
  if (engineRoot) {
    try {
      const bv = JSON.parse(readFileSync(join(engineRoot, "Engine", "Build", "Build.version"), "utf8"));
      if (Number.isInteger(bv?.MajorVersion) && Number.isInteger(bv?.MinorVersion)) {
        return { version: `${bv.MajorVersion}.${bv.MinorVersion}`, source: "UNREAL_ENGINE_ROOT Build.version" };
      }
    } catch {
      /* fall through */
    }
  }
  return null;
}

/** `UE_5.7` tokens → is `5.7` listed. */
export function engineCompatible(compat: string[], version: string): boolean {
  return compat.some((t) => t.replace(/^UE_/i, "") === version);
}

// ── Pack folder in the download cache ──────────────────────────────────────────

/** The pack folder (direct child of a library root) that contains `p`, or null. */
function packFolderOf(policy: ReadPolicy, p: string): string | null {
  for (const root of policy.libraryRoots) {
    if (!isWithin(p, root) || samePath(p, root)) continue;
    const first = relative(normPath(root), normPath(p)).split(sep)[0];
    if (first) return join(normPath(root), first);
  }
  return null;
}

/**
 * Locate a listing's pack folder in the download cache. Tried in order: the download
 * record's path, the newest library placement's root, then a FabLibrary folder whose
 * name ends in `-<first 8 of uid>` (the launcher's naming). Only folders inside a
 * library root are accepted.
 */
export function findPackDir(
  policy: ReadPolicy,
  listing: LibraryListing,
  downloadPath: string | null,
  placements: Placement[],
): { dir: string; via: string } | null {
  const tries: Array<[string | null, string]> = [[downloadPath, "download record path"]];
  const libs = placements
    .filter((p) => p.listingUid === listing.uid && p.targetKind === "library")
    .sort((a, b) => (b.installedAt ?? "").localeCompare(a.installedAt ?? ""));
  for (const p of libs) tries.push([p.root ?? p.files[0]?.path ?? null, "library placement record"]);
  for (const [cand, via] of tries) {
    if (!cand) continue;
    const dir = packFolderOf(policy, cand);
    if (dir && existsSync(dir)) {
      assertReadable(policy, dir);
      return { dir, via };
    }
  }
  const lib = launcherFiles(policy.launcherDir).fabLibrary;
  const suffix = `-${listing.uid.slice(0, 8)}`.toLowerCase();
  if (existsSync(lib)) {
    assertReadable(policy, lib);
    const hit = readdirSync(lib).find((n) => n.toLowerCase().endsWith(suffix));
    if (hit) return { dir: join(lib, hit), via: "FabLibrary folder name" };
  }
  return null;
}

export interface PackFile {
  /** Path relative to the pack's Content folder (platform separator). */
  rel: string;
  bytes: number;
}

/** Every regular file under `<packDir>/Content`; links are skipped and listed. */
export function scanPackContent(
  policy: ReadPolicy,
  packDir: string,
): { contentDir: string; files: PackFile[]; skippedLinks: string[] } | null {
  const contentDir = join(packDir, "Content");
  assertReadable(policy, contentDir);
  if (!existsSync(contentDir) || !statSync(contentDir).isDirectory()) return null;
  const files: PackFile[] = [];
  const skippedLinks: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      const rel = relative(contentDir, abs);
      if (st.isSymbolicLink()) skippedLinks.push(rel);
      else if (st.isDirectory()) walk(abs);
      else if (st.isFile()) files.push({ rel, bytes: st.size });
    }
  };
  walk(contentDir);
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { contentDir, files, skippedLinks };
}

// ── Plan + copy ────────────────────────────────────────────────────────────────

export interface AddPlan {
  copy: PackFile[];
  /** Already in the project with the same byte size. */
  skippedSameSize: string[];
  /** Already in the project with a different byte size (never overwritten). */
  skippedDifferentSize: Array<{ path: string; pack_bytes: number; project_bytes: number }>;
  /** Top-level Content folders that would receive new files (`/Game/<folder>`). */
  topFolders: string[];
}

export function planAdd(files: PackFile[], projectContent: string): AddPlan {
  const plan: AddPlan = { copy: [], skippedSameSize: [], skippedDifferentSize: [], topFolders: [] };
  const tops = new Set<string>();
  for (const f of files) {
    const dest = join(projectContent, f.rel);
    if (existsSync(dest)) {
      const size = statSync(dest).size;
      if (size === f.bytes) plan.skippedSameSize.push(f.rel);
      else plan.skippedDifferentSize.push({ path: f.rel, pack_bytes: f.bytes, project_bytes: size });
      continue;
    }
    plan.copy.push(f);
    tops.add(f.rel.split(sep)[0]!);
  }
  plan.topFolders = [...tops].sort();
  return plan;
}

/**
 * Copy the planned files with an exclusive create (`COPYFILE_EXCL`): a destination that
 * appeared since planning is skipped and reported, never overwritten. Bounded concurrency
 * keeps the server's event loop free during a large pack.
 */
export async function executeCopy(
  contentDir: string,
  projectContent: string,
  files: PackFile[],
  concurrency = 8,
): Promise<{ copied: PackFile[]; skippedAppeared: string[]; failed: Array<{ path: string; error: string }> }> {
  const copied: PackFile[] = [];
  const skippedAppeared: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const f = files[next++]!;
      const dest = join(projectContent, f.rel);
      try {
        await mkdir(dirname(dest), { recursive: true });
        await copyFile(join(contentDir, f.rel), dest, fsConst.COPYFILE_EXCL);
        copied.push(f);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === "EEXIST") skippedAppeared.push(f.rel);
        else failed.push({ path: f.rel, error: code ?? String(e) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  copied.sort((a, b) => a.rel.localeCompare(b.rel));
  return { copied, skippedAppeared, failed };
}

// ── Our own placement record (project Saved/) ─────────────────────────────────

export const ownRecordPath = (projectRoot: string) => join(projectRoot, "Saved", "MCPFab", "placements.jsonl");

export interface OwnPlacement {
  schema: "mcp.fab.placement.v1";
  listingUid: string;
  title: string;
  artifactId: string | null;
  buildVersion: string | null;
  source: string;
  target: { kind: "project"; path: string };
  placedAt: string;
  /** Paths relative to the project's Content folder, with sizes. */
  files: Array<{ path: string; bytes: number }>;
  skipped: string[];
}

export function appendOwnRecord(projectRoot: string, record: OwnPlacement): string {
  const path = ownRecordPath(projectRoot);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n", "utf8");
  return path;
}

export function readOwnRecords(projectRoot: string): OwnPlacement[] {
  const path = ownRecordPath(projectRoot);
  if (!existsSync(path)) return [];
  const out: OwnPlacement[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r?.schema === "mcp.fab.placement.v1" && typeof r.listingUid === "string" && Array.isArray(r.files)) out.push(r);
    } catch {
      /* skip malformed */
    }
  }
  return out;
}

// ── Verify ─────────────────────────────────────────────────────────────────────

/** A placement normalised to Content-relative paths, whichever record it came from. */
export interface ProjectPlacement {
  source: "launcher" | "mcp";
  listingUid: string;
  at: string;
  buildVersion: string | null;
  files: Array<{ rel: string; bytes: number }>;
  /** Files the placement found already present and skipped (only our own record keeps these). */
  skipped: string[];
}

/** Launcher + own project placements into `projectRoot`, Content-relative. */
export function projectPlacements(
  projectRoot: string,
  launcher: Placement[],
  own: OwnPlacement[],
): ProjectPlacement[] {
  const content = join(projectRoot, "Content");
  const out: ProjectPlacement[] = [];
  for (const p of launcher) {
    if (p.targetKind !== "project" || !samePath(p.targetPath, projectRoot)) continue;
    out.push({
      source: "launcher",
      listingUid: p.listingUid,
      at: p.installedAt ?? "",
      buildVersion: p.buildVersion,
      files: p.files.flatMap((f) => {
        const abs = normPath(f.path);
        return isWithin(abs, content) ? [{ rel: relative(content, abs), bytes: f.bytes }] : [];
      }),
      skipped: [],
    });
  }
  for (const r of own) {
    if (!samePath(r.target.path, projectRoot)) continue;
    out.push({
      source: "mcp",
      listingUid: r.listingUid,
      at: r.placedAt,
      buildVersion: r.buildVersion,
      files: r.files.map((f) => ({ rel: f.path.replace(/[\\/]+/g, sep), bytes: f.bytes })),
      skipped: (Array.isArray(r.skipped) ? r.skipped : []).map((p) => p.replace(/[\\/]+/g, sep)),
    });
  }
  return out;
}

/** The scope folder a file is checked for extras in: `X`, or `__External*__/X`. */
function scopeOf(rel: string): string {
  const parts = rel.split(sep);
  return parts[0]!.startsWith("__External") && parts.length > 2 ? join(parts[0]!, parts[1]!) : parts[0]!;
}

export interface VerifyResult {
  placement: { source: string; at: string; build_version: string | null; files: number };
  present_unchanged: number;
  missing: string[];
  changed: Array<{ path: string; recorded_bytes: number; project_bytes: number }>;
  extra: string[];
  scope_folders: string[];
}

/**
 * Compare the project against the newest placement of `uid` into it.
 *   missing — recorded, not on disk;  changed — on disk with a different byte size
 *   (the records hold sizes, not hashes);  extra — files under the pack's own folders
 *   that NO placement record for this project names (not this pack's, not another pack's,
 *   not ours; files our own record skipped as already present count as known). Shared roots are scoped one level deeper for `__ExternalActors__` /
 *   `__ExternalObjects__` (per-map folders) — a top-level folder that is just `Content`
 *   files is not scanned.
 */
export function verifyPlacement(projectRoot: string, uid: string, all: ProjectPlacement[]): VerifyResult | null {
  const mine = all.filter((p) => p.listingUid === uid).sort((a, b) => b.at.localeCompare(a.at));
  const latest = mine[0];
  if (!latest) return null;
  const content = join(projectRoot, "Content");
  const res: VerifyResult = {
    placement: { source: latest.source, at: latest.at, build_version: latest.buildVersion, files: latest.files.length },
    present_unchanged: 0,
    missing: [],
    changed: [],
    extra: [],
    scope_folders: [],
  };
  const scopes = new Set<string>();
  for (const f of latest.files) {
    if (f.rel.includes(sep)) scopes.add(scopeOf(f.rel));
    const abs = join(content, f.rel);
    if (!existsSync(abs)) {
      res.missing.push(f.rel);
      continue;
    }
    const size = statSync(abs).size;
    if (size === f.bytes) res.present_unchanged++;
    else res.changed.push({ path: f.rel, recorded_bytes: f.bytes, project_bytes: size });
  }
  const known = new Set<string>();
  const k = (rel: string) => (process.platform === "win32" ? rel.toLowerCase() : rel);
  for (const p of all) {
    for (const f of p.files) known.add(k(f.rel));
    for (const rel of p.skipped) known.add(k(rel));
  }
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) {
        const rel = relative(content, abs);
        if (!known.has(k(rel))) res.extra.push(rel);
      }
    }
  };
  res.scope_folders = [...scopes].sort();
  for (const s of res.scope_folders) walk(join(content, s));
  res.extra.sort();
  return res;
}
