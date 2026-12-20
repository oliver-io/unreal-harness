/**
 * `fab_*` tools — the launcher's local Fab records and the Add-to-Project copy.
 *
 * Act through the canonical registry (`buildRegistry()`), the same ToolDefs an MCP client
 * reaches. Arrange a SYNTHETIC launcher data directory and project in a temp folder (the
 * record shapes mirror the launcher's fab.jsonl / fab/placements.jsonl / download/queue.json);
 * observe the real filesystem afterwards. Nothing here touches the machine's real launcher
 * data or any real project; UNREAL_MCP_FAB_LAUNCHER_DIR points the tools at the fixture.
 * The editor transport is a stub that records the commands it was sent.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import type { ToolContext } from "../src/registry/types.ts";
import { assertReadable, PathRefused, libraryRootsFrom, type Placement } from "../src/fab/records.ts";
import { covers } from "./harness/coverage.ts";

const registry = buildRegistry();
const call = async (name: string, args: Record<string, unknown>, ctx: ToolContext = downCtx) => {
  const def = registry.get(name);
  if (!def) throw new Error(`${name} not registered`);
  return (await def.handler(def.input.parse(args) as never, ctx)) as any;
};

/** Editor stub: unreachable. */
const downCtx = { conn: { sendCommand: async () => ({ status: "error", error: "editor down (stub)" }) } } as unknown as ToolContext;

/** Editor stub: has project `name` open; records every command. */
function editorCtx(name: string) {
  const sent: Array<{ cmd: string; params: unknown }> = [];
  const ctx = {
    conn: {
      sendCommand: async (cmd: string, params: unknown) => {
        sent.push({ cmd, params });
        if (cmd === "project_context") return { status: "success", result: { name } };
        return { status: "success", result: {} };
      },
    },
  } as unknown as ToolContext;
  return { ctx, sent };
}

const UID_A = "aaaaaaaa-1111-4000-8000-000000000001"; // pack, two records (newest wins)
const UID_B = "bbbbbbbb-2222-4000-8000-000000000002"; // pack, needs UE_5.9 only
const UID_C = "cccccccc-3333-4000-8000-000000000003"; // complete project
const UID_D = "aaaaaaaa-4444-4000-8000-000000000004"; // shares the 8-char prefix with A

let root: string, launcher: string, project: string;
const write = (p: string, data: string | Buffer) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
};
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

function listing(uid: string, title: string, extra: Record<string, unknown>) {
  return { uid, title, listing_type: "3d-model", category: "environments", namespace: "fab", accounts: ["SECRET-ACCOUNT-ID"], raw_json: "{}", ...extra };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-fab-"));
  launcher = join(root, "launcher");
  project = join(root, "Proj");
  const packA = join(launcher, "FabLibrary", "Pack A-aaaaaaaa");
  const packB = join(launcher, "FabLibrary", "Pack B-bbbbbbbb");
  // Pack A: three files under Content, one file outside Content (not copied).
  write(join(packA, "Content", "PackA", "M_One.uasset"), "one");
  write(join(packA, "Content", "PackA", "Sub", "T_Two.uasset"), "two-two");
  write(join(packA, "Content", "Shared", "Map.umap"), "pack-map");
  write(join(packA, "readme.png"), "png");
  write(join(packB, "Content", "PackB", "X.uasset"), "x");
  // Launcher-private data that must never be read.
  write(join(launcher, "auth", "token.json"), "PRIVATE");
  write(join(launcher, "api.json"), "PRIVATE");

  const dlA = (complete: boolean, path: string) => ({
    format: "unreal-engine", quality: null, path, complete, cache_size: 10, downloaded_at: complete ? 2 : 1,
    artifact_id: "ArtA", build_version: "5.6.0-1+++UE5", build_compatibility: ["UE_5.6", "UE_5.7"],
  });
  write(
    join(launcher, "fab.jsonl"),
    jsonl([
      { version: 1, writtenAt: "2026-01-02T00:00:00Z", entries: 5 },
      listing(UID_A, "Pack A", { distribution_method: "asset_pack", compatibility: ["UE_5.6", "UE_5.7"], downloads: [dlA(false, join(launcher, "FabLibrary", "Pack A-aaaa"))], writtenAt: "2026-01-01T00:00:00Z" }),
      listing(UID_A, "Pack A", { distribution_method: "asset_pack", compatibility: ["UE_5.6", "UE_5.7"], downloads: [dlA(true, packA)], writtenAt: "2026-01-01T01:00:00Z" }),
      listing(UID_B, "Pack B", { distribution_method: "asset_pack", compatibility: ["UE_5.9"], downloads: [{ format: "unreal-engine", path: packB, complete: true, build_compatibility: ["UE_5.9"] }], writtenAt: "2026-01-01T00:00:00Z" }),
      listing(UID_C, "Whole Game", { distribution_method: "complete_project", downloads: [{ format: "unreal-engine", path: join(launcher, "FabLibrary", "x"), complete: true }], writtenAt: "2026-01-01T00:00:00Z" }),
      listing(UID_D, "Other A", { distribution_method: "asset_pack", downloads: [], writtenAt: "2026-01-01T00:00:00Z" }),
      "not json",
    ]).replace('"not json"', "{broken"),
  );
  // Project with one pre-existing file of the same size and one of a different size.
  write(join(project, "Proj.uproject"), JSON.stringify({ EngineAssociation: "5.7" }));
  write(join(project, "Content", "Shared", "Map.umap"), "OTHER-MAP-DIFFERENT-SIZE");
  write(join(project, "Content", "PackA", "M_One.uasset"), "ONE"); // same size, different bytes

  const libFiles = [
    { path: join(packA, "Content", "PackA", "M_One.uasset"), bytes: 3 },
    { path: join(packA, "Content", "PackA", "Sub", "T_Two.uasset"), bytes: 7 },
    { path: join(packA, "Content", "Shared", "Map.umap"), bytes: 8 },
    { path: join(packA, "Content", "PackA", "Gone.uasset"), bytes: 4 }, // missing from cache
  ];
  write(
    join(launcher, "fab", "placements.jsonl"),
    jsonl([
      { version: 1, writtenAt: "2026-01-02T00:00:00Z", entries: 2 },
      { id: "p1", accountId: "SECRET-ACCOUNT-ID", listingUid: UID_A, assetFormat: "unreal-engine", artifactId: "ArtA", buildVersion: "5.6.0", kind: "assetPack", target: { kind: "library", path: join(launcher, "FabLibrary") }, files: libFiles, root: join(packA, "Content"), installedAt: "2026-01-01T02:00:00Z", origin: "launcher" },
      // A library placement naming a folder INSIDE the launcher dir other than FabLibrary — must not widen the policy.
      { id: "p2", listingUid: UID_B, target: { kind: "library", path: join(launcher, "auth") }, files: [], root: join(launcher, "auth"), installedAt: "2026-01-01T00:00:00Z" },
    ]),
  );
  write(join(launcher, "download", "queue.json"), JSON.stringify({ version: 1, operations: [{ listingUid: UID_B, state: "queued" }] }));
  process.env.UNREAL_MCP_FAB_LAUNCHER_DIR = launcher;
  process.env.UNREAL_PROJECT_ROOT = project;
  process.env.UNREAL_MCP_FAB_CACHE_DIR = join(root, "harness-cache");
});

afterEach(() => {
  delete process.env.UNREAL_MCP_FAB_LAUNCHER_DIR;
  delete process.env.UNREAL_PROJECT_ROOT;
  delete process.env.UNREAL_MCP_FAB_CACHE_DIR;
  rmSync(root, { recursive: true, force: true });
});

describe("fab read policy", () => {
  test("only the record files and library folders are readable", () => {
    const roots = libraryRootsFrom(launcher, [
      { targetKind: "library", targetPath: join(launcher, "auth") } as Placement,
      { targetKind: "library", targetPath: join(root, "ElsewhereLib") } as Placement,
    ]);
    expect(roots.some((r) => r.toLowerCase().endsWith("auth"))).toBe(false); // inside launcher dir: not trusted
    expect(roots.some((r) => r.toLowerCase().endsWith("elsewherelib"))).toBe(true); // relocated library: trusted
    const policy = { launcherDir: launcher, libraryRoots: roots };
    expect(() => assertReadable(policy, join(launcher, "fab.jsonl"))).not.toThrow();
    expect(() => assertReadable(policy, join(launcher, "FabLibrary", "Pack A-aaaaaaaa", "Content"))).not.toThrow();
    expect(() => assertReadable(policy, join(launcher, "auth", "token.json"))).toThrow(PathRefused);
    expect(() => assertReadable(policy, join(launcher, "api.json"))).toThrow(PathRefused);
    expect(() => assertReadable(policy, join(launcher, "FabLibrary", "..", "api.json"))).toThrow(PathRefused);
  });
});

describe("fab_library_list / fab_asset_detail", () => {
  covers("fab_library_list", "fab_asset_detail");

  test("folds to the newest record per listing and never returns account ids", async () => {
    const r = await call("fab_library_list", {});
    expect(r.status).toBe("success");
    expect(r.result.count).toBe(4);
    expect(r.result.malformed_lines).toBe(1);
    const a = r.result.listings.find((l: any) => l.uid === UID_A);
    expect(a.download.complete).toBe(true);
    expect(a.download.cache_folder.endsWith("Pack A-aaaaaaaa")).toBe(true);
    expect(a.placements).toEqual({ library: 1, project: 0 });
    expect(JSON.stringify(r)).not.toContain("SECRET-ACCOUNT-ID");
    expect(JSON.stringify(r)).not.toContain("raw_json");
  });

  test("filters by query and engine version", async () => {
    expect((await call("fab_library_list", { query: "pack b" })).result.count).toBe(1);
    const v57 = await call("fab_library_list", { compatible_with: "5.7" });
    expect(v57.result.listings.map((l: any) => l.uid)).toEqual([UID_A]);
  });

  test("detail by uid prefix; ambiguous and unknown ids are typed errors", async () => {
    const d = await call("fab_asset_detail", { listing_uid: UID_A.slice(0, 13) });
    expect(d.status).toBe("success");
    expect(d.result.placement_records).toHaveLength(1);
    expect(d.result.downloads[0].build_compatibility).toEqual(["UE_5.6", "UE_5.7"]);
    expect(JSON.stringify(d)).not.toContain("SECRET-ACCOUNT-ID");
    expect((await call("fab_asset_detail", { listing_uid: "aaaaaaaa" })).error_code).toBe("ambiguous_target");
    expect((await call("fab_asset_detail", { listing_uid: "ffffffff" })).error_code).toBe("asset_not_found");
  });
});

describe("fab_download_status", () => {
  covers("fab_download_status");

  test("counts the cache and compares it with the library placement record", async () => {
    const r = await call("fab_download_status", { listing_uid: UID_A });
    expect(r.status).toBe("success");
    expect(r.result.record_complete).toBe(true);
    expect(r.result.cached).toBe(true);
    expect(r.result.cache.files).toBe(3); // readme.png is outside Content
    expect(r.result.against_library_record.missing).toHaveLength(1);
    expect(r.result.against_library_record.missing[0]).toContain("Gone.uasset");
    expect(r.result.ready).toBe(false);
  });

  test("reports download-queue entries naming the listing", async () => {
    const r = await call("fab_download_status", { listing_uid: UID_B });
    expect(r.result.queued).toHaveLength(1);
  });
});

describe("fab_add_to_project", () => {
  covers("fab_add_to_project");

  const launcherHashes = () => ["fab.jsonl", "fab/placements.jsonl", "download/queue.json"].map((f) => sha(join(launcher, f)));

  test("dry_run is the default: plans, reports every skip, writes nothing", async () => {
    const before = launcherHashes();
    const r = await call("fab_add_to_project", { listing_uid: UID_A });
    expect(r.status).toBe("success");
    expect(r.result.dry_run).toBe(true);
    expect(r.result.would_copy).toBe(1);
    expect(r.result.skipped_same_size).toEqual([join("PackA", "M_One.uasset")]);
    expect(r.result.skipped_different_size).toEqual([
      { path: join("Shared", "Map.umap"), pack_bytes: 8, project_bytes: 24 },
    ]);
    expect(r.result.engine_check.status).toBe("compatible");
    expect(r.result.would_refuse).toBeNull();
    expect(existsSync(join(project, "Content", "PackA", "Sub", "T_Two.uasset"))).toBe(false);
    expect(existsSync(join(project, "Saved"))).toBe(false);
    expect(launcherHashes()).toEqual(before);
  });

  test("a real run copies, never overwrites, records under Saved/, leaves launcher files alone", async () => {
    const before = launcherHashes();
    const r = await call("fab_add_to_project", { listing_uid: UID_A, dry_run: false });
    expect(r.status).toBe("success");
    expect(r.result.copied).toBe(1);
    expect(readFileSync(join(project, "Content", "PackA", "Sub", "T_Two.uasset"), "utf8")).toBe("two-two");
    // Pre-existing files keep their bytes.
    expect(readFileSync(join(project, "Content", "PackA", "M_One.uasset"), "utf8")).toBe("ONE");
    expect(readFileSync(join(project, "Content", "Shared", "Map.umap"), "utf8")).toBe("OTHER-MAP-DIFFERENT-SIZE");
    // Own record, one line.
    const rec = readFileSync(join(project, "Saved", "MCPFab", "placements.jsonl"), "utf8").trim().split("\n");
    expect(rec).toHaveLength(1);
    expect(JSON.parse(rec[0]!).files).toEqual([{ path: "PackA/Sub/T_Two.uasset", bytes: 7 }]);
    // No editor connected: the rescan is reported as needed.
    expect(r.result.rescan).toMatchObject({ performed: false, needed: true, paths: ["/Game/PackA"] });
    expect(launcherHashes()).toEqual(before);
    // Second run: everything is a skip, nothing copied, no new record line.
    const again = await call("fab_add_to_project", { listing_uid: UID_A, dry_run: false });
    expect(again.result.copied).toBe(0);
    expect(readFileSync(join(project, "Saved", "MCPFab", "placements.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("asks a connected editor with the same project open to rescan the new folders", async () => {
    const { ctx, sent } = editorCtx("Proj");
    const r = await call("fab_add_to_project", { listing_uid: UID_A, dry_run: false }, ctx);
    expect(r.result.rescan.performed).toBe(true);
    expect(sent.filter((s) => s.cmd === "editor_content_browser_refresh").map((s) => s.params)).toEqual([
      { path: "/Game/PackA", force_rescan: true },
    ]);
  });

  test("does not rescan an editor that has a different project open", async () => {
    const { ctx, sent } = editorCtx("SomeOtherGame");
    const r = await call("fab_add_to_project", { listing_uid: UID_A, dry_run: false }, ctx);
    expect(r.result.rescan).toMatchObject({ performed: false, needed: true });
    expect(sent.some((s) => s.cmd === "editor_content_browser_refresh")).toBe(false);
  });

  test("refuses an engine the record does not list, and complete projects", async () => {
    const dry = await call("fab_add_to_project", { listing_uid: UID_B });
    expect(dry.result.engine_check.status).toBe("incompatible");
    expect(dry.result.would_refuse).toContain("5.7");
    const real = await call("fab_add_to_project", { listing_uid: UID_B, dry_run: false });
    expect(real.status).toBe("error");
    expect(existsSync(join(project, "Content", "PackB"))).toBe(false);
    const ok = await call("fab_add_to_project", { listing_uid: UID_B, engine_version: "5.9" });
    expect(ok.result.engine_check.status).toBe("compatible");
    expect((await call("fab_add_to_project", { listing_uid: UID_C })).error_code).toBe("unsupported_class");
  });
});

describe("fab_verify_install", () => {
  covers("fab_verify_install");

  test("reports missing, changed and extra files against the newest placement", async () => {
    // A launcher project placement of Pack A into this project.
    const placements = join(launcher, "fab", "placements.jsonl");
    const content = join(project, "Content");
    const line = {
      listingUid: UID_A, buildVersion: "5.6.0", target: { kind: "project", path: project.replace(/\\/g, "/") },
      files: [
        { path: join(content, "PackA", "M_One.uasset"), bytes: 3 },
        { path: join(content, "PackA", "Sub", "T_Two.uasset"), bytes: 7 },
        { path: join(content, "Shared", "Map.umap"), bytes: 8 },
      ],
      installedAt: "2026-01-03T00:00:00Z", origin: "launcher",
    };
    writeFileSync(placements, readFileSync(placements, "utf8") + JSON.stringify(line) + "\n");
    write(join(content, "PackA", "Sub", "Added.uasset"), "new");
    const r = await call("fab_verify_install", { listing_uid: UID_A });
    expect(r.status).toBe("success");
    expect(r.result.placement.source).toBe("launcher");
    expect(r.result.present_unchanged).toBe(1); // M_One (same size)
    expect(r.result.missing).toEqual([join("PackA", "Sub", "T_Two.uasset")]);
    expect(r.result.changed).toEqual([{ path: join("Shared", "Map.umap"), recorded_bytes: 8, project_bytes: 24 }]);
    expect(r.result.extra).toEqual([join("PackA", "Sub", "Added.uasset")]);
    expect(r.result.ok).toBe(false);
  });

  test("uses this harness's own record after a real add", async () => {
    await call("fab_add_to_project", { listing_uid: UID_A, dry_run: false });
    const r = await call("fab_verify_install", { listing_uid: UID_A });
    expect(r.result.placement.source).toBe("mcp");
    expect(r.result.ok).toBe(true);
    expect(r.result.extra).toEqual([]); // M_One pre-existed: our record lists it as skipped, so it is known
  });

  test("no recorded placement is a typed error", async () => {
    expect((await call("fab_verify_install", { listing_uid: UID_B })).error_code).toBe("asset_not_found");
  });
});

// ── The harness download cache (packs fab_remote_download completed) ───────────

const UID_H = "hhhhhhhh-5555-4000-8000-000000000005"; // known only to the harness cache

function harnessPack(uid: string, title: string, engines: string[], withMarker = true) {
  const dir = join(root, "harness-cache", `${title.replace(/\W+/g, "_")}-${uid.slice(0, 8)}`);
  write(join(dir, "Content", "PackH", "M_H.uasset"), "hhh");
  write(join(dir, "Content", "PackH", "Sub", "T_H.uasset"), "hh");
  if (withMarker) {
    write(
      join(dir, ".mcpfab.json"),
      JSON.stringify({
        schema: "mcp.fab.cache.v1", listing_uid: uid, title, asset_id: "asset-h", artifact_id: "ArtH",
        build_version: "5.7.0", engine_versions: engines, files: ["Content/PackH/M_H.uasset", "Content/PackH/Sub/T_H.uasset"],
        completed_at: "2026-12-20T00:00:00Z",
      }),
    );
  }
  return dir;
}

describe("fab harness download cache", () => {
  test("fab_library_list reports complete cached packs and partial folders", async () => {
    harnessPack(UID_H, "Pack H", ["UE_5.7"]);
    const partial = harnessPack("pppppppp-0000", "Partial", ["UE_5.7"], false);
    const env = await call("fab_library_list", {});
    expect(env.status).toBe("success");
    const hc = env.result.harness_cache;
    expect(hc.packs.map((p: any) => p.uid)).toEqual([UID_H]);
    expect(hc.packs[0].files).toBe(2);
    expect(hc.partial_folders).toEqual([partial]);
  });

  test("fab_add_to_project places a harness-cached pack the launcher never saw (dry_run, then real)", async () => {
    harnessPack(UID_H, "Pack H", ["UE_5.7"]);
    const dry = await call("fab_add_to_project", { listing_uid: UID_H.slice(0, 8) });
    expect(dry.status).toBe("success");
    expect(dry.result.source).toBe("harness_cache");
    expect(dry.result.would_copy).toBe(2);
    expect(existsSync(join(project, "Content", "PackH"))).toBe(false);

    const { ctx, sent } = editorCtx("Proj");
    const real = await call("fab_add_to_project", { listing_uid: UID_H, dry_run: false }, ctx);
    expect(real.status).toBe("success");
    expect(real.result.copied).toBe(2);
    expect(readFileSync(join(project, "Content", "PackH", "Sub", "T_H.uasset"), "utf8")).toBe("hh");
    expect(sent.filter((c) => c.cmd === "editor_content_browser_refresh").map((c) => (c.params as any).path)).toEqual(["/Game/PackH"]);
    const verify = await call("fab_verify_install", { listing_uid: UID_H });
    expect(verify.status).toBe("success");
    expect(verify.result.ok).toBe(true);
  });

  test("a harness-cached pack is refused for an engine its marker does not list", async () => {
    harnessPack(UID_H, "Pack H", ["UE_5.9"]);
    const env = await call("fab_add_to_project", { listing_uid: UID_H, dry_run: false });
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("invalid_argument");
    expect(existsSync(join(project, "Content", "PackH"))).toBe(false);
  });

  test("a folder without the completion marker is never a source", async () => {
    harnessPack(UID_H, "Pack H", ["UE_5.7"], false);
    const env = await call("fab_add_to_project", { listing_uid: UID_H });
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("asset_not_found");
    expect(env.error_hint).toContain("harness download cache");
  });

  test("the launcher's own copy still wins when it is complete", async () => {
    const env = await call("fab_add_to_project", { listing_uid: UID_A });
    expect(env.status).toBe("success");
    expect(env.result.source).toBe("launcher");
  });

  test("a cache directory inside the launcher's data directory is refused", async () => {
    process.env.UNREAL_MCP_FAB_CACHE_DIR = join(launcher, "auth");
    const env = await call("fab_library_list", {});
    expect(env.result.harness_cache.error).toContain("overlaps the launcher");
  });
});
