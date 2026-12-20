/**
 * Domain: fab (online half) — the owner's Fab library and pack downloads, through the
 * engine's own Fab editor plugin and the Fab session the OWNER signed into in the editor
 * (`Fab.Login` in the editor console, finished in the browser). The harness never holds,
 * returns or logs the token: the editor plugin reads it from Fab's session only to sign a
 * request (Plugin: Private/Commands/MCPFabCommands.cpp, MCPFabSession.cpp; every Fab URL
 * is in MCPFabEndpoints.cpp).
 *
 *   fab_login_status         — is a Fab session live (no network).
 *   fab_remote_library_list  — one page of the owned library (read-only network).
 *   fab_remote_asset_detail  — one listing, found by walking the library (read-only).
 *   fab_remote_download      — install one listing's Unreal pack into the harness download
 *                              cache (src/fab/cache.ts). dry_run DEFAULTS TO TRUE. Never writes
 *                              into a non-empty folder; placing it in a project is
 *                              fab_add_to_project (same never-overwrite rules as the launcher path).
 *   fab_remote_job_status    — poll a download (or a list/detail job that outlived its wait).
 *
 * All five need editor plugin protocol PLUGIN_PROTOCOL.fabRemote. Contract: docs/USAGE.md §2.25.
 */

import { z } from "zod";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ToolContext, ToolDef } from "../registry/types.ts";
import { PLUGIN_PROTOCOL, defineTool, pluginTooOld } from "./_shared.ts";
import { envelopeError, isRecord, type Envelope } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";
import { cacheFolderName, readMarker, resolveCacheDir, scanCache } from "../fab/cache.ts";
import { loadLauncherState, resolveLauncherDir } from "../fab/records.ts";
import { resolveEngineVersion, resolveProject } from "../fab/placement.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const POLL_MS = 250;

const gate = (ctx: ToolContext, what: string) => pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.fabRemote, what);

// ── Listing shape (GET /e/accounts/{id}/ue/library results[]) ──────────────────

const s = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** `…/listings/<uid>…` → uid (lower case). */
export function listingUidFromUrl(url: string | null): string | null {
  const m = url?.match(/\/listings\/([^/?#]+)/);
  return m ? m[1]!.toLowerCase() : null;
}

export interface RemoteVersion {
  artifact_id: string | null;
  engine_versions: string[];
  build_versions: string[];
  target_platforms: string[];
}

export interface RemoteListing {
  listing_uid: string | null;
  title: string | null;
  asset_id: string | null;
  namespace: string | null;
  listing_type: string | null;
  distribution_method: string | null;
  seller: string | null;
  source: string | null;
  url: string | null;
  legacy_item_id: string | null;
  project_versions: RemoteVersion[];
}

/** Defensive summary of one library entry (the engine documents these fields as
 *  "additionally available", FabMyFolderIntegration.cpp:228-240). */
export function summarizeListing(o: unknown): RemoteListing {
  const r = isRecord(o) ? o : {};
  const url = s(r.url);
  return {
    listing_uid: listingUidFromUrl(url),
    title: s(r.title),
    asset_id: s(r.assetId),
    namespace: s(r.assetNamespace),
    listing_type: s(r.listingType),
    distribution_method: s(r.distributionMethod),
    seller: s(r.seller),
    source: s(r.source),
    url,
    legacy_item_id: s(r.legacyItemId),
    project_versions: (Array.isArray(r.projectVersions) ? r.projectVersions : []).map((v) => {
      const pv = isRecord(v) ? v : {};
      return {
        artifact_id: s(pv.artifactId),
        engine_versions: strs(pv.engineVersions),
        build_versions: strs(pv.buildVersions),
        target_platforms: strs(pv.targetPlatforms),
      };
    }),
  };
}

/** Which local copies exist for a listing uid: the launcher's record, the harness cache. */
function localCopies(): (uid: string | null) => { launcher_record: boolean; harness_cache: boolean } {
  const launcherUids = new Set<string>();
  const dir = resolveLauncherDir();
  if ("dir" in dir) {
    try {
      for (const l of loadLauncherState(dir.dir).listings) launcherUids.add(l.uid.toLowerCase());
    } catch {
      /* no launcher records: nothing local */
    }
  }
  const cache = resolveCacheDir();
  const cached = new Set("dir" in cache ? scanCache(cache.dir).packs.map((p) => p.uid) : []);
  return (uid) => ({ launcher_record: !!uid && launcherUids.has(uid), harness_cache: !!uid && cached.has(uid) });
}

// ── Jobs ───────────────────────────────────────────────────────────────────────

/** Start a wire command that answers with a job ticket, then poll it for up to waitSeconds. */
async function runJob(ctx: ToolContext, command: string, params: Record<string, unknown>, waitSeconds: number): Promise<Envelope> {
  const start = await ctx.conn.sendCommand(command, params);
  if (start.status !== "success") return start;
  const jobId = isRecord(start.result) ? s(start.result.job_id) : null;
  if (!jobId) return envelopeError(`${command} answered without a job_id`, { code: ErrorCode.INTERNAL });
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    const st = await ctx.conn.sendCommand("fab_remote_job_status", { job_id: jobId });
    if (st.status !== "success") return st;
    const r = isRecord(st.result) ? st.result : {};
    if (r.state === "done") return { status: "success", result: { job_id: jobId, ...(isRecord(r.result) ? r.result : {}) } };
    if (r.state === "failed") {
      return envelopeError(s(r.error) ?? "Fab job failed", {
        code: (s(r.error_code) as ErrorCode | null) ?? ErrorCode.INTERNAL,
        hint: "Nothing was changed. fab_login_status shows whether the Fab session is still live.",
      });
    }
    if (Date.now() >= deadline || ctx.signal?.aborted) {
      return {
        status: "success",
        result: { job_id: jobId, state: "running", phase: r.phase ?? null, note: "Still running: poll fab_remote_job_status with this job_id." },
      };
    }
    await sleep(POLL_MS);
  }
}

const waitSeconds = (def: number) =>
  z.number().int().min(1).max(600).default(def).describe("How long to wait for Fab before returning the job_id to poll.");

// ── fab_login_status ───────────────────────────────────────────────────────────

const fabLoginStatus = defineTool({
  name: "fab_login_status",
  domain: "fab",
  description:
    "Is a Fab session live in the connected editor? Reads the engine Fab plugin's state (no " +
    "network): fab_plugin_loaded, production_environment, custom_token_configured (refused if " +
    "set), eos_signed_in_accounts, logged_in, token_expires_in_seconds; when not logged in, the " +
    "reason and the owner's action (type Fab.Login in the editor console and finish the sign-in " +
    "in the browser). The token itself is never returned. Agents never sign in.",
  input: z.object({}),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: async (_args, ctx) => (await gate(ctx, "fab_login_status")) ?? ctx.conn.sendCommand("fab_login_status", {}),
});

// ── fab_remote_library_list ────────────────────────────────────────────────────

const fabRemoteLibraryList = defineTool({
  name: "fab_remote_library_list",
  domain: "fab",
  description:
    "One page of the owner's Fab library, read online through the editor's Fab session (the " +
    "request UE's own Fab plugin makes; read-only). Each entry: listing_uid (from its fab.com " +
    "url), title, asset_id, namespace, listing_type, distribution_method, seller, url, " +
    "project_versions[{artifact_id, engine_versions (UE_5.x), build_versions, target_platforms}] " +
    "and local {launcher_record, harness_cache}. Page with next_cursor → cursor. query filters " +
    "this page by title/uid substring. raw:true adds the untouched entries. Needs a Fab session " +
    "(fab_login_status); refuses with feature_disabled otherwise, sending nothing.",
  input: z.object({
    count: z.number().int().min(1).max(100).default(50).describe("Entries per page (Fab's page size)."),
    cursor: z.string().default("").describe("next_cursor from the previous page; empty = first page."),
    query: z.string().default("").describe("Case-insensitive substring of title or listing_uid, applied to this page."),
    raw: z.boolean().default(false).describe("Also return the untouched library entries."),
    wait_seconds: waitSeconds(60),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: async (args, ctx) => {
    const tooOld = await gate(ctx, "fab_remote_library_list");
    if (tooOld) return tooOld;
    const env = await runJob(ctx, "fab_remote_library_list", { count: args.count, cursor: args.cursor }, args.wait_seconds);
    if (env.status !== "success" || !isRecord(env.result) || !Array.isArray(env.result.results)) return env;
    const local = localCopies();
    const q = args.query.trim().toLowerCase();
    const rawEntries = env.result.results as unknown[];
    const listings = rawEntries
      .map((o) => ({ ...summarizeListing(o), raw: o }))
      .filter((l) => !q || `${l.title ?? ""} ${l.listing_uid ?? ""}`.toLowerCase().includes(q))
      .map(({ raw, ...l }) => ({ ...l, local: local(l.listing_uid), ...(args.raw ? { raw } : {}) }));
    return {
      status: "success",
      result: {
        page_entries: rawEntries.length,
        count: listings.length,
        listings,
        next_cursor: s(env.result.next_cursor),
      },
    };
  },
});

// ── fab_remote_asset_detail ────────────────────────────────────────────────────

/** Walk the library for one listing; the found entry, or an envelope. */
async function lookup(ctx: ToolContext, id: string, maxPages: number, wait: number) {
  const env = await runJob(ctx, "fab_remote_asset_detail", { listing_uid: id, max_pages: maxPages }, wait);
  if (env.status !== "success" || !isRecord(env.result)) return env;
  if (env.result.state === "running") return env;
  if (env.result.found !== true) {
    return envelopeError(`No listing '${id}' in the owner's Fab library (${env.result.pages_scanned ?? "?"} page(s) scanned)`, {
      code: ErrorCode.ASSET_NOT_FOUND,
      hint:
        env.result.library_exhausted === true
          ? "The whole library was scanned. Use a listing uid from fab_remote_library_list (or the listing's fab.com url)."
          : "Not in the pages scanned: raise max_pages, or use fab_remote_library_list to find it.",
    });
  }
  return { listing: summarizeListing(env.result.listing), raw: env.result.listing, matchedBy: s(env.result.matched_by), pages: env.result.pages_scanned };
}

const listingId = z
  .string()
  .min(8)
  .describe("The listing uid (as in fab_remote_library_list / the fab.com url) or asset_id; a prefix of 8+ characters is enough.");

const fabRemoteAssetDetail = defineTool({
  name: "fab_remote_asset_detail",
  domain: "fab",
  description:
    "One listing of the owner's Fab library, found online by walking the library pages through " +
    "the editor's Fab session (read-only): the fab_remote_library_list fields plus description, " +
    "images (urls), matched_by (listing_url | asset_id), pages_scanned and local copies. Needs a " +
    "Fab session; refuses with feature_disabled otherwise.",
  input: z.object({
    listing_uid: listingId,
    max_pages: z.number().int().min(1).max(100).default(30).describe("Library pages (100 entries each) to scan at most."),
    wait_seconds: waitSeconds(120),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: async (args, ctx) => {
    const tooOld = await gate(ctx, "fab_remote_asset_detail");
    if (tooOld) return tooOld;
    const found = await lookup(ctx, args.listing_uid, args.max_pages, args.wait_seconds);
    if ("status" in found) return found;
    const raw = isRecord(found.raw) ? found.raw : {};
    return {
      status: "success",
      result: {
        ...found.listing,
        description: s(raw.description),
        images: (Array.isArray(raw.images) ? raw.images : []).map((i) => (isRecord(i) ? s(i.url) : null)).filter(Boolean),
        matched_by: found.matchedBy,
        pages_scanned: found.pages,
        local: localCopies()(found.listing.listing_uid),
      },
    };
  },
});

// ── fab_remote_download ────────────────────────────────────────────────────────

/** The project version to download: by artifact_id, else the one listing the engine. */
export function pickVersion(
  versions: RemoteVersion[],
  artifactId: string,
  engine: string | null,
): RemoteVersion | { error: string } {
  if (artifactId) {
    const v = versions.find((x) => x.artifact_id === artifactId);
    return v ?? { error: `artifact_id '${artifactId}' is not one of the listing's project versions` };
  }
  if (!engine) return { error: "the engine version is unknown: pass engine_version (e.g. '5.7') or project_root" };
  const fits = versions.filter((v) => v.artifact_id && v.engine_versions.some((e) => e.replace(/^UE_/i, "") === engine));
  if (fits.length === 0) return { error: `no project version of this listing lists UE ${engine}` };
  return fits[fits.length - 1]!;
}

const fabRemoteDownload = defineTool({
  name: "fab_remote_download",
  domain: "fab",
  description:
    "Download one listing's Unreal pack from the owner's Fab library into the harness download " +
    "cache (<cache>/<title>-<uid8>/Content/**, the launcher's FabLibrary layout; cache = " +
    "UNREAL_MCP_FAB_CACHE_DIR, default %LOCALAPPDATA%/UnrealMCP/FabLibrary), through the editor's " +
    "Fab session and Fab's own downloader. Picks the project version for the engine " +
    "(engine_version, else the project's) or artifact_id. dry_run DEFAULTS TO TRUE: finds the " +
    "listing (read-only library walk), picks the version, checks the session and the destination " +
    "and returns the plan — no manifest request, nothing written. A real run returns a job_id: " +
    "poll fab_remote_job_status until state done (the editor writes a .mcpfab.json completion " +
    "marker after checking every file is on disk), then place it with fab_add_to_project " +
    "(dry_run first). Refuses: a complete_project listing, a non-empty destination (never " +
    "overwrites; an already-complete copy is reported, not fetched again), no Fab session. Uses " +
    "Fab's undocumented manifest endpoint; if Epic changes it the job fails saying so.",
  input: z.object({
    listing_uid: listingId,
    engine_version: z.string().default("").describe("Engine version to pick the pack for, e.g. '5.7'. Default: the project's."),
    project_root: z.string().default("").describe("Project whose engine version to use. Default: UNREAL_PROJECT_ROOT."),
    artifact_id: z.string().default("").describe("Pick this project version exactly (overrides the engine match)."),
    max_pages: z.number().int().min(1).max(100).default(30).describe("Library pages to scan for the listing."),
    wait_seconds: waitSeconds(120),
    dry_run: z.boolean().default(true).describe("Default TRUE: plan only. Pass false to download."),
  }),
  annotations: { destructiveHint: false, idempotentHint: false },
  handler: async (args, ctx) => {
    const tooOld = await gate(ctx, "fab_remote_download");
    if (tooOld) return tooOld;
    const cache = resolveCacheDir();
    if ("error" in cache) return envelopeError(cache.error, { code: ErrorCode.INVALID_PATH });

    const found = await lookup(ctx, args.listing_uid, args.max_pages, args.wait_seconds);
    if ("status" in found) return found; // an error, or the lookup still running (job_id to poll)
    const l = found.listing;
    const uid = l.listing_uid ?? l.asset_id;
    if (!uid || !l.asset_id) {
      return envelopeError("The library entry has no listing url uid or assetId - its shape may have changed", { code: ErrorCode.INTERNAL });
    }
    if ((l.distribution_method ?? "").toLowerCase().includes("complete_project")) {
      return envelopeError(`'${l.title}' is a complete project, not a pack to add to a project`, {
        code: ErrorCode.UNSUPPORTED_CLASS,
        hint: "Create a project from it with the Epic Games Launcher.",
      });
    }
    let engine: { version: string; source: string } | null = null;
    if (!args.artifact_id) {
      const proj = resolveProject(args.project_root);
      engine = resolveEngineVersion(args.engine_version, "error" in proj ? "" : proj.uproject);
    }
    const version = pickVersion(l.project_versions, args.artifact_id, engine?.version ?? null);
    if ("error" in version) {
      return envelopeError(`Cannot pick a pack for '${l.title}': ${version.error}`, {
        code: ErrorCode.INVALID_ARGUMENT,
        hint: `Project versions: ${l.project_versions.map((v) => `${v.artifact_id} [${v.engine_versions.join(", ")}]`).join("; ") || "none"}.`,
      });
    }

    const dest = join(cache.dir, cacheFolderName(l.title ?? uid, uid));
    const plan = {
      listing_uid: uid,
      title: l.title,
      asset_id: l.asset_id,
      artifact_id: version.artifact_id,
      engine_versions: version.engine_versions,
      engine: engine ?? (args.artifact_id ? { version: null, source: "artifact_id argument" } : null),
      dest_dir: dest,
    };
    const marker = readMarker(dest);
    if (marker) {
      return {
        status: "success",
        result: { ...plan, already_cached: true, files: marker.files, completed_at: marker.completedAt, dry_run: args.dry_run, next: "fab_add_to_project" },
      };
    }
    if (existsSync(dest) && readdirSync(dest).length > 0) {
      return envelopeError(`The cache folder '${dest}' is not empty and has no completion marker (a partial download)`, {
        code: ErrorCode.NAME_COLLISION,
        hint: "Nothing was requested. A download never writes over files: remove the folder, then retry.",
      });
    }
    const wire = await ctx.conn.sendCommand("fab_remote_download", {
      listing_uid: uid,
      asset_id: l.asset_id,
      namespace: l.namespace ?? "",
      artifact_id: version.artifact_id,
      title: l.title ?? "",
      build_version: version.build_versions[version.build_versions.length - 1] ?? "",
      engine_versions: version.engine_versions,
      dest_dir: dest,
      dry_run: args.dry_run,
    });
    if (wire.status !== "success") return wire;
    return {
      status: "success",
      result: {
        ...plan,
        ...(isRecord(wire.result) ? wire.result : {}),
        dry_run: args.dry_run,
        ...(args.dry_run ? {} : { next: "poll fab_remote_job_status with job_id; when done, fab_add_to_project (dry_run first)" }),
      },
    };
  },
});

// ── fab_remote_job_status ──────────────────────────────────────────────────────

const fabRemoteJobStatus = defineTool({
  name: "fab_remote_job_status",
  domain: "fab",
  description:
    "Poll a fab_remote_* job in the connected editor: state (running | done | failed), phase, " +
    "percent, completed_bytes / total_bytes, elapsed_seconds, result (when done: a download's " +
    "dest_dir, files, total_bytes, top_folders, marker) and error / error_code (when failed; " +
    "response bodies quoted there are redacted). Jobs live in the editor process: a restarted " +
    "editor has none.",
  input: z.object({ job_id: z.string().min(1).describe("job_id from fab_remote_download (or a list/detail call that outlived its wait).") }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: async (args, ctx) =>
    (await gate(ctx, "fab_remote_job_status")) ?? ctx.conn.sendCommand("fab_remote_job_status", { job_id: args.job_id }),
});

export const fabRemoteTools: ToolDef[] = [
  fabLoginStatus,
  fabRemoteLibraryList,
  fabRemoteAssetDetail,
  fabRemoteDownload,
  fabRemoteJobStatus,
];
