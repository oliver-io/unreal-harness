/**
 * fab_login_status / fab_remote_* — the online Fab tools, against an editor STUB that answers
 * the plugin's wire commands the way MCPFabCommands.cpp does (job tickets + fab_remote_job_status).
 * Nothing here talks to Fab or a real editor. These are bridge tools (the pytest @covers ledger,
 * tests/integration/test_fab.py, owns their coverage); this file checks the server side: the
 * protocol gate, job polling, listing summaries, version choice, the cache-folder rules and the
 * exact wire payload a download sends. It also pins the C++ token-hygiene structure.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import type { ToolContext } from "../src/registry/types.ts";
import { listingUidFromUrl, pickVersion } from "../src/domains/fab_remote.ts";

const registry = buildRegistry();
const call = async (name: string, args: Record<string, unknown>, ctx: ToolContext) => {
  const def = registry.get(name);
  if (!def) throw new Error(`${name} not registered`);
  return (await def.handler(def.input.parse(args) as never, ctx)) as any;
};

const UID = "a1b2c3d4-0000-4000-8000-00000000000a";
const entry = (uid: string, title: string, extra: Record<string, unknown> = {}) => ({
  title,
  description: "desc",
  assetId: `asset-${uid.slice(0, 4)}`,
  assetNamespace: "ns1",
  listingType: "3d-model",
  seller: "Seller",
  source: "fab",
  url: `https://www.fab.com/listings/${uid}`,
  distributionMethod: "asset_pack",
  images: [{ url: "https://img/1.png", width: 1, height: 1 }],
  projectVersions: [
    { artifactId: "Art56", engineVersions: ["UE_5.5", "UE_5.6"], buildVersions: ["5.6.0-1"], targetPlatforms: ["Windows"] },
    { artifactId: "Art57", engineVersions: ["UE_5.7"], buildVersions: ["5.7.0-2"], targetPlatforms: ["Windows"] },
  ],
  ...extra,
});

interface StubOpts {
  protocol?: number;
  library?: unknown[];
  fail?: { error: string; error_code: string };
  runningPolls?: number; // job_status answers "running" this many times before done
  never?: boolean; // job never finishes
}

/** Editor stub speaking the fab_* wire protocol. Records every command. */
function stub(o: StubOpts = {}) {
  const sent: Array<{ cmd: string; params: any }> = [];
  const jobs = new Map<string, { result: any; polls: number }>();
  let n = 0;
  const library = o.library ?? [entry(UID, "Castle Kit"), entry("ffffffff-9999", "Other", { distributionMethod: "complete_project" })];
  const ctx = {
    conn: {
      sendCommand: async (cmd: string, params: any) => {
        sent.push({ cmd, params });
        if (cmd === "mcp_status") return { status: "success", result: { protocol: o.protocol ?? 19 } };
        if (cmd === "fab_login_status") return { status: "success", result: { logged_in: true, fab_plugin_loaded: true } };
        const ticket = (result: any) => {
          const id = `job${++n}`;
          jobs.set(id, { result, polls: 0 });
          return { status: "success", result: { job_id: id, state: "running" } };
        };
        if (cmd === "fab_remote_library_list") return ticket({ results: library.slice(0, params.count), next_cursor: "CUR2" });
        if (cmd === "fab_remote_asset_detail") {
          const q = String(params.listing_uid).toLowerCase();
          const hit = library.find((e: any) => e.url.toLowerCase().includes(`/listings/${q}`) || e.assetId.toLowerCase().startsWith(q));
          return ticket(hit ? { found: true, matched_by: "listing_url", listing: hit, pages_scanned: 1 } : { found: false, pages_scanned: 1, library_exhausted: true });
        }
        if (cmd === "fab_remote_download") {
          if (params.dry_run) return { status: "success", result: { dry_run: true, logged_in: true } };
          return ticket({ dest_dir: params.dest_dir, files: 2 });
        }
        if (cmd === "fab_remote_job_status") {
          const j = jobs.get(params.job_id);
          if (!j) return { status: "error", error: "no job", error_code: "asset_not_found" };
          if (o.never || j.polls++ < (o.runningPolls ?? 0)) return { status: "success", result: { state: "running", phase: "page 1" } };
          if (o.fail) return { status: "success", result: { state: "failed", ...o.fail } };
          return { status: "success", result: { state: "done", result: j.result } };
        }
        return { status: "error", error: `unexpected ${cmd}` };
      },
    },
  } as unknown as ToolContext;
  return { ctx, sent };
}

let root: string, cache: string, project: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-fabr-"));
  cache = join(root, "cache");
  project = join(root, "Proj");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "Proj.uproject"), JSON.stringify({ EngineAssociation: "5.7" }));
  process.env.UNREAL_MCP_FAB_CACHE_DIR = cache;
  process.env.UNREAL_MCP_FAB_LAUNCHER_DIR = join(root, "no-launcher");
  process.env.UNREAL_PROJECT_ROOT = project;
});
afterEach(() => {
  delete process.env.UNREAL_MCP_FAB_CACHE_DIR;
  delete process.env.UNREAL_MCP_FAB_LAUNCHER_DIR;
  delete process.env.UNREAL_PROJECT_ROOT;
  rmSync(root, { recursive: true, force: true });
});

const TOOLS: Array<[string, Record<string, unknown>]> = [
  ["fab_login_status", {}],
  ["fab_remote_library_list", {}],
  ["fab_remote_asset_detail", { listing_uid: UID }],
  ["fab_remote_download", { listing_uid: UID }],
  ["fab_remote_job_status", { job_id: "x" }],
];

describe("fab remote: protocol gate", () => {
  test("an editor plugin below protocol 19 gets nothing but mcp_status", async () => {
    for (const [name, args] of TOOLS) {
      const { ctx, sent } = stub({ protocol: 18 });
      const env = await call(name, args, ctx);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("feature_disabled");
      expect(sent.map((c) => c.cmd)).toEqual(["mcp_status"]);
    }
  });

  test("fab_login_status passes the plugin's answer through", async () => {
    const { ctx } = stub();
    const env = await call("fab_login_status", {}, ctx);
    expect(env.result.logged_in).toBe(true);
  });
});

describe("fab remote: library list + detail", () => {
  test("polls the job and summarises each entry; local copies are flagged", async () => {
    const marker = join(cache, `Castle_Kit-${UID.slice(0, 8)}`);
    mkdirSync(join(marker, "Content", "X"), { recursive: true });
    writeFileSync(join(marker, ".mcpfab.json"), JSON.stringify({ schema: "mcp.fab.cache.v1", listing_uid: UID, title: "Castle Kit", files: [] }));
    const { ctx, sent } = stub({ runningPolls: 2 });
    const env = await call("fab_remote_library_list", { count: 10 }, ctx);
    expect(env.status).toBe("success");
    expect(env.result.page_entries).toBe(2);
    expect(env.result.next_cursor).toBe("CUR2");
    const castle = env.result.listings.find((l: any) => l.title === "Castle Kit");
    expect(castle.listing_uid).toBe(UID);
    expect(castle.asset_id).toBe("asset-a1b2");
    expect(castle.namespace).toBe("ns1");
    expect(castle.project_versions.map((v: any) => v.artifact_id)).toEqual(["Art56", "Art57"]);
    expect(castle.local).toEqual({ launcher_record: false, harness_cache: true });
    expect(castle.raw).toBeUndefined();
    expect(sent.filter((c) => c.cmd === "fab_remote_job_status").length).toBe(3);
    expect(sent.find((c) => c.cmd === "fab_remote_library_list")!.params).toEqual({ count: 10, cursor: "" });
  });

  test("query filters the page; raw adds the untouched entries", async () => {
    const { ctx } = stub();
    const env = await call("fab_remote_library_list", { query: "castle", raw: true }, ctx);
    expect(env.result.count).toBe(1);
    expect(env.result.listings[0].raw.assetNamespace).toBe("ns1");
  });

  test("a failed job is an error carrying the plugin's (already redacted) message and code", async () => {
    const { ctx } = stub({ fail: { error: "Fab library request: HTTP 401.", error_code: "internal" } });
    const env = await call("fab_remote_library_list", {}, ctx);
    expect(env.status).toBe("error");
    expect(env.error).toContain("HTTP 401");
    expect(env.error_code).toBe("internal");
  });

  test("a job that outlives wait_seconds returns its job_id to poll", async () => {
    const { ctx } = stub({ never: true });
    const env = await call("fab_remote_library_list", { wait_seconds: 1 }, ctx);
    expect(env.status).toBe("success");
    expect(env.result.state).toBe("running");
    expect(env.result.job_id).toBe("job1");
  });

  test("detail: found by listing uid; unknown listing is asset_not_found", async () => {
    const { ctx } = stub();
    const env = await call("fab_remote_asset_detail", { listing_uid: UID.slice(0, 8) }, ctx);
    expect(env.status).toBe("success");
    expect(env.result.title).toBe("Castle Kit");
    expect(env.result.description).toBe("desc");
    expect(env.result.images).toEqual(["https://img/1.png"]);
    const miss = await call("fab_remote_asset_detail", { listing_uid: "zzzzzzzz" }, stub().ctx);
    expect(miss.error_code).toBe("asset_not_found");
  });
});

describe("fab remote: download", () => {
  test("dry_run is the default: picks the project's engine version, sends dry_run:true, writes nothing", async () => {
    const { ctx, sent } = stub();
    const env = await call("fab_remote_download", { listing_uid: UID }, ctx);
    expect(env.status).toBe("success");
    expect(env.result.dry_run).toBe(true);
    expect(env.result.artifact_id).toBe("Art57");
    expect(env.result.engine.version).toBe("5.7");
    expect(env.result.dest_dir).toBe(join(cache, `Castle_Kit-${UID.slice(0, 8)}`));
    const wire = sent.find((c) => c.cmd === "fab_remote_download")!.params;
    expect(wire).toEqual({
      listing_uid: UID, asset_id: "asset-a1b2", namespace: "ns1", artifact_id: "Art57", title: "Castle Kit",
      build_version: "5.7.0-2", engine_versions: ["UE_5.7"], dest_dir: env.result.dest_dir, dry_run: true,
    });
    expect(() => readdirSync(cache)).toThrow(); // the cache folder was not even created
  });

  test("a real run forwards dry_run:false and returns the job to poll", async () => {
    const { ctx } = stub();
    const env = await call("fab_remote_download", { listing_uid: UID, dry_run: false, engine_version: "5.6" }, ctx);
    expect(env.status).toBe("success");
    expect(env.result.artifact_id).toBe("Art56");
    expect(env.result.job_id).toBe("job2"); // job1 was the detail lookup
    expect(env.result.next).toContain("fab_remote_job_status");
  });

  test("refuses: complete projects, an engine no version lists, a non-empty unmarked folder", async () => {
    const cp = await call("fab_remote_download", { listing_uid: "ffffffff" }, stub().ctx);
    expect(cp.error_code).toBe("unsupported_class");

    const noEngine = await call("fab_remote_download", { listing_uid: UID, engine_version: "5.9" }, stub().ctx);
    expect(noEngine.error_code).toBe("invalid_argument");
    expect(noEngine.error_hint).toContain("Art57 [UE_5.7]");

    const dest = join(cache, `Castle_Kit-${UID.slice(0, 8)}`);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "partial.bin"), "x");
    const { ctx, sent } = stub();
    const busy = await call("fab_remote_download", { listing_uid: UID, dry_run: false }, ctx);
    expect(busy.error_code).toBe("name_collision");
    expect(sent.some((c) => c.cmd === "fab_remote_download")).toBe(false);
    expect(readFileSync(join(dest, "partial.bin"), "utf8")).toBe("x");
  });

  test("an already complete copy is reported, not fetched again", async () => {
    const dest = join(cache, `Castle_Kit-${UID.slice(0, 8)}`);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, ".mcpfab.json"), JSON.stringify({ schema: "mcp.fab.cache.v1", listing_uid: UID, title: "Castle Kit", files: ["a", "b"] }));
    const { ctx, sent } = stub();
    const env = await call("fab_remote_download", { listing_uid: UID, dry_run: false }, ctx);
    expect(env.result.already_cached).toBe(true);
    expect(env.result.files).toBe(2);
    expect(sent.some((c) => c.cmd === "fab_remote_download")).toBe(false);
  });
});

describe("fab remote: helpers", () => {
  test("listing uid from a fab.com url", () => {
    expect(listingUidFromUrl("https://www.fab.com/listings/ABC-123?x=1")).toBe("abc-123");
    expect(listingUidFromUrl("https://www.fab.com/sellers/x")).toBeNull();
  });

  test("version choice: artifact_id exact, else the last version listing the engine", () => {
    const v = [
      { artifact_id: "A", engine_versions: ["UE_5.7"], build_versions: [], target_platforms: [] },
      { artifact_id: "B", engine_versions: ["UE_5.7"], build_versions: [], target_platforms: [] },
    ];
    expect(pickVersion(v, "A", null)).toEqual(v[0]!);
    expect(pickVersion(v, "", "5.7")).toEqual(v[1]!);
    expect("error" in pickVersion(v, "", null)).toBe(true);
    expect("error" in pickVersion(v, "Z", "5.7")).toBe(true);
  });
});

describe("fab remote: C++ token hygiene (structure)", () => {
  const dir = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP/Private/Commands");
  const src = (f: string) => readFileSync(join(dir, f), "utf8");
  const files = ["MCPFabCommands.cpp", "MCPFabSession.cpp", "MCPFabEndpoints.cpp"];

  test("no fab file logs anything (so nothing can log the token)", () => {
    for (const f of files) expect(src(f)).not.toMatch(/UE_LOG|GLog|FMsg::Logf|printf\s*\(/);
  });

  test("the Authorization header and every Fab URL live only in MCPFabEndpoints.cpp", () => {
    for (const f of files.filter((x) => x !== "MCPFabEndpoints.cpp")) {
      expect(src(f)).not.toContain("Authorization");
      expect(src(f)).not.toMatch(/TEXT\("https?:/);
    }
    expect(src("MCPFabEndpoints.cpp")).toContain('TEXT("Authorization")');
    expect(src("MCPFabEndpoints.cpp")).toContain('TEXT("https://www.fab.com")');
  });

  test("the session never serialises its token field", () => {
    for (const f of files) expect(src(f)).not.toMatch(/Set\w*Field\([^;]*\bToken\b/);
  });

  test("a configured custom token is refused before Fab's GetAuthToken (which logs it) is called", () => {
    const s = src("MCPFabSession.cpp");
    expect(s.indexOf("bCustomToken)")).toBeGreaterThan(0);
    expect(s.indexOf("if (Out.bCustomToken)")).toBeLessThan(s.indexOf("FabAuthToken();"));
  });
});
