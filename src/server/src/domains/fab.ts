/**
 * Domain: fab — the Fab packs the Epic Games Launcher has already downloaded, and
 * placing them into a project the way the launcher's "Add to Project" does.
 * (The online half — the owner's Fab library and downloads through the editor's Fab
 * plugin — is domains/fab_remote.ts; its downloads land in the harness cache,
 * src/fab/cache.ts, which fab_add_to_project / fab_verify_install also read.)
 *
 * LOCAL ONLY. No network, no Epic/Fab login, no tokens: the tools read the launcher's own
 * records (fab.jsonl, fab/placements.jsonl, download/queue.json) and its FabLibrary download
 * cache, through an allowlist that refuses every other path under the launcher's data
 * directory (its login and browser data). Downloading, purchasing and adding to the
 * library stay launcher actions the owner takes. The launcher's files are never written.
 *
 * Server-local tools (no editor needed) — except that a real fab_add_to_project asks a
 * connected editor, when it has the same project open, to rescan the new folders.
 * Implementation: src/fab/records.ts (records + read policy), src/fab/placement.ts (copy +
 * verify). Contract: docs/USAGE.md §2.25.
 */

import { z } from "zod";
import { basename, join, sep } from "node:path";
import type { ToolContext, ToolDef } from "../registry/types.ts";
import { defineTool } from "./_shared.ts";
import { envelopeError, isRecord, type Envelope } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";
import {
  PathRefused,
  compatibilityOf,
  findListing,
  loadLauncherState,
  normPath,
  pickUnrealDownload,
  readQueueFor,
  resolveLauncherDir,
  type LibraryListing,
} from "../fab/records.ts";
import {
  appendOwnRecord,
  engineCompatible,
  executeCopy,
  findPackDir,
  planAdd,
  projectPlacements,
  readOwnRecords,
  resolveEngineVersion,
  resolveProject,
  scanPackContent,
  verifyPlacement,
} from "../fab/placement.ts";
import { cachePolicy, findCached, resolveCacheDir, scanCache } from "../fab/cache.ts";

const COVERAGE_NOTE =
  "Lists the listings the launcher has recorded locally (downloaded or otherwise handled " +
  "in the launcher) — not necessarily every listing the account owns.";

type State = ReturnType<typeof loadLauncherState>;

/** Load launcher state, or the error envelope to return. */
function loadState(): State | Envelope {
  const dir = resolveLauncherDir();
  if ("error" in dir) {
    return envelopeError(dir.error, {
      code: ErrorCode.FEATURE_DISABLED,
      hint: "Point UNREAL_MCP_FAB_LAUNCHER_DIR at the Epic Games Launcher data directory.",
    });
  }
  try {
    return loadLauncherState(dir.dir);
  } catch (e) {
    return refusedOrInternal(e);
  }
}

function refusedOrInternal(e: unknown): Envelope {
  if (e instanceof PathRefused) {
    return envelopeError(e.message, {
      code: ErrorCode.INVALID_PATH,
      hint: "Nothing was read. The fab tools never open launcher login/config/browser data.",
    });
  }
  return envelopeError(e, { code: ErrorCode.INTERNAL });
}

const isEnvelope = (v: unknown): v is Envelope => isRecord(v) && (v.status === "error" || v.status === "success");

/** Resolve `listing_uid` (full uid or ≥8-char prefix) to exactly one listing. */
function oneListing(state: State, id: string): LibraryListing | Envelope {
  const hits = findListing(state.listings, id);
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) {
    return envelopeError(`'${id}' matches ${hits.length} listings`, {
      code: ErrorCode.AMBIGUOUS_TARGET,
      hint: `Use a longer uid: ${hits.map((h) => `${h.uid} (${h.title})`).join("; ")}`,
    });
  }
  return envelopeError(`No listing '${id}' in the launcher's local library record`, {
    code: ErrorCode.ASSET_NOT_FOUND,
    hint: "fab_library_list shows the uids. " + COVERAGE_NOTE + " Download it in the launcher first.",
  });
}

function summary(state: State, l: LibraryListing) {
  const dl = pickUnrealDownload(l);
  const pack = findPackDir(state.policy, l, dl?.path ?? null, state.placements);
  return {
    uid: l.uid,
    title: l.title,
    listing_type: l.listingType,
    category: l.category,
    distribution_method: l.distributionMethod,
    compatibility: compatibilityOf(l, dl),
    download: dl
      ? {
          format: dl.format,
          complete: dl.complete,
          build_version: dl.buildVersion,
          artifact_id: dl.artifactId,
          cache_size: dl.cacheSize,
          cache_folder: pack?.dir ?? null,
        }
      : null,
    other_formats: l.downloads.filter((d) => d.format !== "unreal-engine").map((d) => d.format),
    placements: {
      library: state.placements.filter((p) => p.listingUid === l.uid && p.targetKind === "library").length,
      project: state.placements.filter((p) => p.listingUid === l.uid && p.targetKind === "project").length,
    },
  };
}

const listingUid = z
  .string()
  .min(1)
  .describe("Listing uid from fab_library_list — the full uid, or a unique prefix of at least 8 characters.");
const projectRoot = z
  .string()
  .default("")
  .describe("Project directory (contains the .uproject). Default: UNREAL_PROJECT_ROOT.");

// ── fab_library_list ───────────────────────────────────────────────────────────

/** Packs fab_remote_download completed into the harness cache (and folders without a marker). */
function harnessCacheSummary(q: string) {
  const cache = resolveCacheDir();
  if ("error" in cache) return { error: cache.error };
  const { packs, partial } = scanCache(cache.dir);
  return {
    folder: cache.dir,
    packs: packs
      .filter((p) => !q || `${p.title} ${p.uid}`.toLowerCase().includes(q))
      .map((p) => ({
        uid: p.uid,
        title: p.title,
        folder: p.dir,
        files: p.files,
        build_version: p.buildVersion,
        compatibility: p.engineVersions,
        completed_at: p.completedAt,
      })),
    partial_folders: partial,
  };
}

const fabLibraryList = defineTool({
  name: "fab_library_list",
  domain: "fab",
  description:
    "List the Fab listings the Epic Games Launcher has recorded on this machine (its fab.jsonl, " +
    "newest record per listing): uid, title, listing_type, category, distribution_method " +
    "(asset_pack | complete_project), compatibility (UE_5.x tokens), the Unreal-format download " +
    "{complete, build_version, cache_size, cache_folder} and how many library/project placements " +
    "the launcher recorded. Local only (no network, no login); covers what the launcher has " +
    "handled, not necessarily the whole owned library (fab_remote_library_list reads the whole " +
    "library online). Also harness_cache: packs fab_remote_download completed into the harness " +
    "download cache, and partial_folders (no completion marker). Filters: query (substring of " +
    "title, uid or category), compatible_with ('5.7').",
  input: z.object({
    query: z.string().default("").describe("Case-insensitive substring of title, uid or category."),
    compatible_with: z.string().default("").describe("Engine version like '5.7': keep listings whose record lists it."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: (args) => {
    const state = loadState();
    if (isEnvelope(state)) return state;
    try {
      const q = args.query.trim().toLowerCase();
      const v = args.compatible_with.trim();
      const listings = state.listings
        .filter((l) => !q || `${l.title} ${l.uid} ${l.category ?? ""}`.toLowerCase().includes(q))
        .filter((l) => !v || engineCompatible(compatibilityOf(l, pickUnrealDownload(l)), v))
        .map((l) => summary(state, l));
      return {
        status: "success",
        result: {
          count: listings.length,
          listings,
          coverage: COVERAGE_NOTE,
          records_present: state.recordsPresent,
          malformed_lines: state.malformedLines,
          harness_cache: harnessCacheSummary(q),
        },
      };
    } catch (e) {
      return refusedOrInternal(e);
    }
  },
});

// ── fab_asset_detail ───────────────────────────────────────────────────────────

const fabAssetDetail = defineTool({
  name: "fab_asset_detail",
  domain: "fab",
  description:
    "One Fab listing in full from the launcher's local records: the fab_library_list summary plus " +
    "every download the record holds (format, quality, complete, artifact_id, build_version, " +
    "build_compatibility, path) and every placement the launcher recorded (library or project " +
    "target, root, file count, total bytes, build_version, installed_at). Local only. The " +
    "record's account ids and raw store JSON are never returned.",
  input: z.object({ listing_uid: listingUid }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: (args) => {
    const state = loadState();
    if (isEnvelope(state)) return state;
    const l = oneListing(state, args.listing_uid);
    if (isEnvelope(l)) return l;
    try {
      return {
        status: "success",
        result: {
          ...summary(state, l),
          thumbnail_url: l.thumbnailUrl,
          recorded_at: l.writtenAt,
          downloads: l.downloads.map((d) => ({
            format: d.format,
            quality: d.quality,
            complete: d.complete,
            artifact_id: d.artifactId,
            build_version: d.buildVersion,
            build_compatibility: d.buildCompatibility,
            cache_size: d.cacheSize,
            path: d.path,
          })),
          placement_records: state.placements
            .filter((p) => p.listingUid === l.uid)
            .map((p) => ({
              target_kind: p.targetKind,
              target_path: p.targetPath,
              root: p.root,
              files: p.files.length,
              bytes: p.files.reduce((n, f) => n + f.bytes, 0),
              build_version: p.buildVersion,
              installed_at: p.installedAt,
              origin: p.origin,
            })),
        },
      };
    } catch (e) {
      return refusedOrInternal(e);
    }
  },
});

// ── fab_download_status ────────────────────────────────────────────────────────

const fabDownloadStatus = defineTool({
  name: "fab_download_status",
  domain: "fab",
  description:
    "Is a listing's Unreal pack in the launcher's FabLibrary download cache, and is that copy " +
    "complete? Returns record_complete (the launcher's flag), cached (pack folder found), " +
    "cache {folder, files, bytes} counted on disk under <pack>/Content, against_library_record " +
    "{recorded_files, missing[], changed[] (byte size differs)} compared with the launcher's newest " +
    "library placement record, queued[] (download-queue entries naming the listing) and ready " +
    "(complete, cached, nothing missing). Local only; downloading itself is a launcher action.",
  input: z.object({ listing_uid: listingUid }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: (args) => {
    const state = loadState();
    if (isEnvelope(state)) return state;
    const l = oneListing(state, args.listing_uid);
    if (isEnvelope(l)) return l;
    try {
      const dl = pickUnrealDownload(l);
      const pack = findPackDir(state.policy, l, dl?.path ?? null, state.placements);
      const scan = pack ? scanPackContent(state.policy, pack.dir) : null;
      const libRec = state.placements
        .filter((p) => p.listingUid === l.uid && p.targetKind === "library")
        .sort((a, b) => (b.installedAt ?? "").localeCompare(a.installedAt ?? ""))[0];
      let against: Record<string, unknown> | null = null;
      if (libRec && pack) {
        const onDisk = new Map((scan?.files ?? []).map((f) => [join(pack.dir, "Content", f.rel).toLowerCase(), f.bytes]));
        const missing: string[] = [];
        const changed: Array<{ path: string; recorded_bytes: number; cache_bytes: number }> = [];
        for (const f of libRec.files) {
          const abs = normPath(f.path);
          // Only files under <pack>/Content are part of what Add to Project copies.
          if (!abs.toLowerCase().startsWith(join(pack.dir, "Content").toLowerCase() + sep)) continue;
          const size = onDisk.get(abs.toLowerCase());
          if (size === undefined) missing.push(abs);
          else if (size !== f.bytes) changed.push({ path: abs, recorded_bytes: f.bytes, cache_bytes: size });
        }
        against = { recorded_at: libRec.installedAt, recorded_files: libRec.files.length, missing, changed };
      }
      const queue = readQueueFor(state.policy, l.uid);
      const missingCount = Array.isArray(against?.missing) ? (against!.missing as unknown[]).length : 0;
      return {
        status: "success",
        result: {
          uid: l.uid,
          title: l.title,
          format: dl?.format ?? null,
          record_complete: dl?.complete ?? false,
          cached: !!scan,
          cache: pack
            ? {
                folder: pack.dir,
                found_via: pack.via,
                files: scan?.files.length ?? 0,
                bytes: scan?.files.reduce((n, f) => n + f.bytes, 0) ?? 0,
                skipped_links: scan?.skippedLinks ?? [],
              }
            : null,
          against_library_record: against,
          queued: queue.queued,
          ready: !!dl?.complete && !!scan && missingCount === 0,
        },
      };
    } catch (e) {
      return refusedOrInternal(e);
    }
  },
});

// ── fab_add_to_project ─────────────────────────────────────────────────────────

/** Ask a connected editor that has THIS project open to rescan; else say a rescan is needed. */
async function rescan(ctx: ToolContext, uproject: string, folders: string[]) {
  const paths = folders.map((f) => `/Game/${f}`);
  const ctxEnv = await ctx.conn.sendCommand("project_context", {});
  const name = isRecord(ctxEnv.result) && typeof ctxEnv.result.name === "string" ? ctxEnv.result.name : null;
  const ours = basename(uproject).replace(/\.uproject$/i, "");
  if (ctxEnv.status !== "success" || !name) {
    return { performed: false, needed: true, paths, reason: "no editor connected" };
  }
  if (name.toLowerCase() !== ours.toLowerCase()) {
    return { performed: false, needed: true, paths, reason: `the connected editor has '${name}' open, not '${ours}'` };
  }
  const results = [];
  for (const path of paths) {
    const r = await ctx.conn.sendCommand("editor_content_browser_refresh", { path, force_rescan: true });
    results.push({ path, ok: r.status === "success", error: r.status === "success" ? undefined : r.error });
  }
  const allOk = results.every((r) => r.ok);
  return { performed: true, needed: !allOk, paths, results };
}

/** A downloaded pack to place: from the launcher's FabLibrary, or from this harness's cache. */
interface PackSource {
  kind: "launcher" | "harness_cache";
  uid: string;
  title: string;
  artifactId: string | null;
  buildVersion: string | null;
  compat: string[];
  packDir: string;
  scan: NonNullable<ReturnType<typeof scanPackContent>>;
}

/** The launcher's copy of a listing, or why it cannot be used. */
function launcherSource(state: State, l: LibraryListing): PackSource | Envelope {
  if (l.distributionMethod === "complete_project") {
    return envelopeError(`'${l.title}' is a complete project, not a pack to add to a project`, {
      code: ErrorCode.UNSUPPORTED_CLASS,
      hint: "Create a project from it in the launcher.",
    });
  }
  const dl = pickUnrealDownload(l);
  if (!dl) {
    return envelopeError(`'${l.title}' has no Unreal Engine download in the launcher record`, {
      code: ErrorCode.UNSUPPORTED_CLASS,
      hint: `Formats recorded: ${l.downloads.map((d) => d.format).join(", ") || "none"}.`,
    });
  }
  const pack = findPackDir(state.policy, l, dl.path, state.placements);
  const scan = pack ? scanPackContent(state.policy, pack.dir) : null;
  if (!dl.complete || !pack || !scan) {
    return envelopeError(`'${l.title}' is not fully downloaded in the launcher's FabLibrary cache`, {
      code: ErrorCode.ASSET_NOT_FOUND,
      hint: "Download it in the Epic Games Launcher (or with fab_remote_download), then check fab_download_status.",
    });
  }
  return {
    kind: "launcher",
    uid: l.uid,
    title: l.title,
    artifactId: dl.artifactId,
    buildVersion: dl.buildVersion,
    compat: compatibilityOf(l, dl),
    packDir: pack.dir,
    scan,
  };
}

/** This harness's cached copy (fab_remote_download), null when there is none. */
function harnessSource(id: string): PackSource | Envelope | null {
  const cache = resolveCacheDir();
  if ("error" in cache) return null;
  const hits = findCached(cache.dir, id);
  if (hits.length > 1) {
    return envelopeError(`'${id}' matches ${hits.length} packs in the harness download cache`, {
      code: ErrorCode.AMBIGUOUS_TARGET,
      hint: `Use a longer uid: ${hits.map((h) => `${h.uid} (${h.title})`).join("; ")}`,
    });
  }
  const hit = hits[0];
  if (!hit) return null;
  const policy = cachePolicy(cache.dir);
  const scan = scanPackContent(policy, hit.dir);
  if (!scan) return null;
  return {
    kind: "harness_cache",
    uid: hit.uid,
    title: hit.title,
    artifactId: hit.artifactId,
    buildVersion: hit.buildVersion,
    compat: hit.engineVersions,
    packDir: hit.dir,
    scan,
  };
}

/**
 * The launcher's copy first (its record is the authority for what it downloaded); the harness
 * cache when the launcher has no such listing, no launcher directory, or no complete copy.
 */
function resolveSource(id: string): PackSource | Envelope {
  const state = loadState();
  let launcherErr: Envelope;
  if (isEnvelope(state)) {
    launcherErr = state;
  } else {
    const l = oneListing(state, id);
    const s = isEnvelope(l) ? l : launcherSource(state, l);
    if (!isEnvelope(s)) return s;
    launcherErr = s;
  }
  const fallsBack = launcherErr.error_code === ErrorCode.ASSET_NOT_FOUND || launcherErr.error_code === ErrorCode.FEATURE_DISABLED;
  if (!fallsBack) return launcherErr;
  const h = harnessSource(id);
  if (h) return h;
  return {
    ...launcherErr,
    error_hint: `${launcherErr.error_hint ?? ""} The harness download cache (fab_remote_download) has no complete copy either.`.trim(),
  };
}

const fabAddToProject = defineTool({
  name: "fab_add_to_project",
  domain: "fab",
  description:
    "Place a downloaded Fab Unreal pack into a project exactly as the launcher's Add to Project " +
    "does: copy <pack>/Content/** into <project>/Content/** keeping relative paths (no " +
    "renaming, so the pack's /Game/ references stay valid). A file that already exists in the " +
    "project is SKIPPED, never overwritten; every skip is reported (skipped_same_size[], " +
    "skipped_different_size[]); the copy uses an exclusive create, so a file appearing mid-copy is " +
    "skipped too. dry_run DEFAULTS TO TRUE: returns the plan (would_copy count/bytes, top folders, " +
    "skips, engine check) and writes nothing. Refuses: an incomplete or uncached download, a " +
    "complete_project listing, and a project engine version the record's compatibility list does " +
    "not include (engine from engine_version, else the .uproject, else UNREAL_ENGINE_ROOT). A real " +
    "run appends what it placed to <project>/Saved/MCPFab/placements.jsonl (the launcher's files are " +
    "never written), then asks a connected editor with the same project open to rescan the new " +
    "/Game folders — otherwise rescan.needed is true. Large packs take minutes. Local only. " +
    "Source (result.source): the launcher's FabLibrary copy when its record has the listing " +
    "complete, else a complete copy fab_remote_download put in the harness download cache.",
  input: z.object({
    listing_uid: listingUid,
    project_root: projectRoot,
    engine_version: z.string().default("").describe("Override the project's engine version, e.g. '5.7'."),
    list_files: z.boolean().default(false).describe("Also return every file that would be / was copied."),
    dry_run: z.boolean().default(true).describe("Default TRUE: plan only. Pass false to copy."),
  }),
  annotations: { destructiveHint: false, idempotentHint: true },
  handler: async (args, ctx) => {
    const proj = resolveProject(args.project_root);
    if ("error" in proj) return envelopeError(proj.error, { code: ErrorCode.INVALID_ARGUMENT, hint: proj.hint });
    try {
      const src = resolveSource(args.listing_uid);
      if (isEnvelope(src)) return src;
      const l = { uid: src.uid, title: src.title };
      const dl = { buildVersion: src.buildVersion, artifactId: src.artifactId };
      const pack = { dir: src.packDir };
      const scan = src.scan;
      const compat = src.compat;
      const engine = resolveEngineVersion(args.engine_version, proj.uproject);
      const engineCheck = !compat.length
        ? { status: "not_recorded", compatibility: compat, project_engine: engine }
        : !engine
          ? { status: "unknown_project_engine", compatibility: compat, project_engine: null }
          : { status: engineCompatible(compat, engine.version) ? "compatible" : "incompatible", compatibility: compat, project_engine: engine };
      const projectContent = join(proj.root, "Content");
      const plan = planAdd(scan.files, projectContent);
      const base = {
        uid: l.uid,
        title: l.title,
        build_version: dl.buildVersion,
        source: src.kind,
        source_folder: pack.dir,
        project: proj.root,
        engine_check: engineCheck,
        pack_files: scan.files.length,
        skipped_same_size: plan.skippedSameSize,
        skipped_different_size: plan.skippedDifferentSize,
        skipped_links: scan.skippedLinks,
        top_folders: plan.topFolders,
      };
      const blocked =
        engineCheck.status === "incompatible"
          ? `engine ${engine!.version} is not in the record's compatibility list (${compat.join(", ")})`
          : engineCheck.status === "unknown_project_engine"
            ? "the project's engine version could not be determined"
            : null;
      if (args.dry_run) {
        return {
          status: "success",
          result: {
            ...base,
            dry_run: true,
            would_copy: plan.copy.length,
            would_copy_bytes: plan.copy.reduce((n, f) => n + f.bytes, 0),
            would_refuse: blocked,
            ...(args.list_files ? { files: plan.copy.map((f) => f.rel) } : {}),
          },
        };
      }
      if (blocked) {
        return envelopeError(`Refused: ${blocked}. Nothing was copied.`, {
          code: ErrorCode.INVALID_ARGUMENT,
          hint:
            engineCheck.status === "incompatible"
              ? `The ${src.kind === "launcher" ? "launcher record" : "download marker"} does not list this engine for the pack.`
              : "Pass engine_version (e.g. '5.7') or set UNREAL_ENGINE_ROOT.",
        });
      }
      const out = await executeCopy(scan.contentDir, projectContent, plan.copy);
      const record = out.copied.length
        ? appendOwnRecord(proj.root, {
            schema: "mcp.fab.placement.v1",
            listingUid: l.uid,
            title: l.title,
            artifactId: dl.artifactId,
            buildVersion: dl.buildVersion,
            source: pack.dir,
            target: { kind: "project", path: proj.root },
            placedAt: new Date().toISOString(),
            files: out.copied.map((f) => ({ path: f.rel.split(sep).join("/"), bytes: f.bytes })),
            skipped: [...plan.skippedSameSize, ...plan.skippedDifferentSize.map((s) => s.path), ...out.skippedAppeared],
          })
        : null;
      const tops = [...new Set(out.copied.map((f) => f.rel.split(sep)[0]!))].sort();
      const rescanResult = tops.length ? await rescan(ctx, proj.uproject, tops) : { performed: false, needed: false, paths: [] };
      return {
        status: out.failed.length ? "error" : "success",
        ...(out.failed.length
          ? { error: `${out.failed.length} file(s) failed to copy`, error_code: ErrorCode.INTERNAL }
          : {}),
        result: {
          ...base,
          dry_run: false,
          copied: out.copied.length,
          copied_bytes: out.copied.reduce((n, f) => n + f.bytes, 0),
          skipped_appeared_during_copy: out.skippedAppeared,
          failed: out.failed,
          record,
          rescan: rescanResult,
          ...(args.list_files ? { files: out.copied.map((f) => f.rel) } : {}),
        },
      };
    } catch (e) {
      return refusedOrInternal(e);
    }
  },
});

// ── fab_verify_install ─────────────────────────────────────────────────────────

const fabVerifyInstall = defineTool({
  name: "fab_verify_install",
  domain: "fab",
  description:
    "Check a placed Fab pack against its newest placement record for the project — the " +
    "launcher's fab/placements.jsonl or this harness's <project>/Saved/MCPFab/placements.jsonl. " +
    "Returns present_unchanged (count), missing[] (recorded, not on disk), changed[] (byte size " +
    "differs — the records hold sizes, not hashes) and extra[] (files under the pack's own " +
    "folders that no placement record for this project names). The launcher records only the " +
    "files it actually copied, so files it skipped as already present are not 'missing'. " +
    "Read-only, local only.",
  input: z.object({ listing_uid: listingUid, project_root: projectRoot }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: (args) => {
    const proj = resolveProject(args.project_root);
    if ("error" in proj) return envelopeError(proj.error, { code: ErrorCode.INVALID_ARGUMENT, hint: proj.hint });
    const state = loadState();
    let l: { uid: string; title: string } | Envelope = isEnvelope(state) ? state : oneListing(state, args.listing_uid);
    if (isEnvelope(l)) {
      // A pack fab_remote_download fetched may be unknown to the launcher.
      const cache = resolveCacheDir();
      const hits = "dir" in cache ? findCached(cache.dir, args.listing_uid) : [];
      if (hits.length !== 1) return l;
      l = { uid: hits[0]!.uid, title: hits[0]!.title };
    }
    try {
      const launcherPlacements = isEnvelope(state) ? [] : state.placements;
      const all = projectPlacements(proj.root, launcherPlacements, readOwnRecords(proj.root));
      const v = verifyPlacement(proj.root, l.uid, all);
      if (!v) {
        return envelopeError(`No placement of '${l.title}' into '${proj.root}' is recorded`, {
          code: ErrorCode.ASSET_NOT_FOUND,
          hint: "Neither the launcher nor fab_add_to_project recorded placing this pack in this project.",
        });
      }
      return {
        status: "success",
        result: { uid: l.uid, title: l.title, project: proj.root, ok: !v.missing.length && !v.changed.length, ...v },
      };
    } catch (e) {
      return refusedOrInternal(e);
    }
  },
});

export const fabTools: ToolDef[] = [fabLibraryList, fabAssetDetail, fabDownloadStatus, fabAddToProject, fabVerifyInstall];
