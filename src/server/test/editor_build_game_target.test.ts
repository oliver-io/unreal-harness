/**
 * Guard-slice test for the `editor_build_game_target` TOOL (host-local UBT
 * build). Act: invoke the handler pulled from the canonical registry
 * (`buildRegistry()`), the same ToolDef an MCP client's call is dispatched to.
 *
 * Scope — validation gates ONLY. The handler runs four cheap, real checks
 * before it ever reaches `spawnSync` (project-root resolution, the Unix-path
 * fallback, the exactly-one-`.uproject` scan, the engine `Build.bat` probe);
 * every test here arranges real directories/files on disk and asserts the
 * documented error object each gate returns. No UBT process is ever spawned:
 * the deepest case stops at the Build.bat stat (UNREAL_ENGINE_ROOT unset or
 * pointing at a dir without Engine/Build/BatchFiles/Build.bat), so the shared
 * build lock / toolchain are never touched. The POSITIVE path (a real
 * multi-minute UBT build) is deliberately untested — see the #DEFERRED note in
 * docs/loops/tests/TASKS.md; mocking the spawn would test the mock.
 *
 * GAP-067 block (second describe): the build-lock refusal, the -NoUBA default and
 * the non-blocking spawn. The lock cases run against the REAL lock module
 * (`src/build/lock.ts`, reset via its `__test` hook). The spawn cases (Windows
 * only) point UNREAL_ENGINE_ROOT at a temp engine whose Engine/Build/BatchFiles/
 * Build.bat is a real two-line batch file that echoes its arguments and sleeps —
 * a real child process through the handler's real shell spawn, never UBT.
 *
 * Env handling: the handler reads UNREAL_PROJECT_ROOT / UNREAL_ENGINE_ROOT at
 * CALL time (no import-time snapshot), so each test sets process.env directly
 * and afterEach restores the originals — state never bleeds into other test
 * files sharing this bun process.
 */

import { expect, test, describe, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { acquire, status as lockStatus, __test as lockTest } from "../src/build/lock.ts";
import { handleStatusHttp } from "../src/status/http.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import { covers } from "./harness/coverage.ts";

// The handler never touches the bridge (host-local subprocess tool); a
// connection-less context matches how result_read.test.ts drives it.
const ctx = { conn: undefined } as unknown as ToolContext;

function buildGameTargetTool(): ToolDef {
  const def = buildRegistry().get("editor_build_game_target");
  if (!def)
    throw new Error("editor_build_game_target not registered in the canonical registry");
  return def;
}

const savedProjectRoot = process.env.UNREAL_PROJECT_ROOT;
const savedEngineRoot = process.env.UNREAL_ENGINE_ROOT;
const scratchDirs: string[] = [];

/** Real temp dir the test owns; cleaned in afterEach. */
function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "mcp-ubt-guard-"));
  scratchDirs.push(d);
  return d;
}

beforeEach(() => {
  // Every test states its own env; start from "nothing configured".
  delete process.env.UNREAL_PROJECT_ROOT;
  delete process.env.UNREAL_ENGINE_ROOT;
});

afterEach(() => {
  // Restore the real env (other test files / the harness may rely on it) and
  // drop scratch dirs even when an assertion above failed.
  if (savedProjectRoot === undefined) delete process.env.UNREAL_PROJECT_ROOT;
  else process.env.UNREAL_PROJECT_ROOT = savedProjectRoot;
  if (savedEngineRoot === undefined) delete process.env.UNREAL_ENGINE_ROOT;
  else process.env.UNREAL_ENGINE_ROOT = savedEngineRoot;
  lockTest.reset();
  for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("editor_build_game_target validation gates (no UBT spawn)", () => {
  covers("editor_build_game_target");

  test("no project_root arg and no UNREAL_PROJECT_ROOT: invalid_argument, actionable hint", async () => {
    const r: any = await buildGameTargetTool().handler({ project_root: "", target: "", use_uba: false }, ctx);
    expect(r.success).toBe(false);
    expect(r.error).toContain("No project root configured");
    expect(r.error_code).toBe("invalid_argument");
    expect(r.error_hint).toContain("UNREAL_PROJECT_ROOT");
  });

  // The next two tests encode host-Windows semantics: the handler discards a
  // Unix-shaped project_root ONLY when the build host is Windows (a container
  // caller passing "/workspace"). On a POSIX host "/..." is a native path and
  // is scanned directly, so these cases don't exist there.
  test.skipIf(process.platform !== "win32")("Unix-only path is rejected and falls back to the env root", async () => {
    // Env root is a REAL empty dir: if the fallback happens, the next gate
    // (the .uproject scan) fires and names THAT dir — proving "/workspace"
    // was discarded rather than scanned.
    const envRoot = makeDir();
    process.env.UNREAL_PROJECT_ROOT = envRoot;
    const r: any = await buildGameTargetTool().handler(
      { project_root: "/workspace", target: "", use_uba: false },
      ctx,
    );
    expect(r.success).toBe(false);
    expect(r.error_code).toBe("invalid_argument");
    expect(r.error).toContain(envRoot);
    expect(r.error).toContain("found 0");
  });

  test.skipIf(process.platform !== "win32")("Unix-only path with no env fallback: the no-root error, not a scan of '/workspace'", async () => {
    const r: any = await buildGameTargetTool().handler(
      { project_root: "/workspace", target: "", use_uba: false },
      ctx,
    );
    expect(r.success).toBe(false);
    expect(r.error).toContain("No project root configured");
    expect(r.error_code).toBe("invalid_argument");
  });

  test("project root with zero .uproject files: invalid_argument naming the count", async () => {
    const root = makeDir();
    const r: any = await buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx);
    expect(r.success).toBe(false);
    expect(r.error_code).toBe("invalid_argument");
    expect(r.error).toContain(root);
    expect(r.error).toContain("found 0");
    expect(r.error_hint).toContain(".uproject");
  });

  test("project root with two .uproject files: ambiguous, refused", async () => {
    const root = makeDir();
    writeFileSync(join(root, "GameA.uproject"), "{}");
    writeFileSync(join(root, "GameB.uproject"), "{}");
    const r: any = await buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx);
    expect(r.success).toBe(false);
    expect(r.error_code).toBe("invalid_argument");
    expect(r.error).toContain("found 2");
  });

  test("valid single-.uproject root but UNREAL_ENGINE_ROOT unset: engine-not-located, no spawn", async () => {
    const root = makeDir();
    writeFileSync(join(root, "Game.uproject"), "{}");
    const r: any = await buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx);
    expect(r.success).toBe(false);
    expect(r.error_code).toBe("invalid_argument");
    expect(r.error).toContain("Unreal engine not located");
    expect(r.error_hint).toContain("UNREAL_ENGINE_ROOT");
  });

  test("UNREAL_ENGINE_ROOT set but missing Engine/Build/BatchFiles/Build.bat: engine-not-located", async () => {
    const root = makeDir();
    writeFileSync(join(root, "Game.uproject"), "{}");
    // A real dir with the Engine/ skeleton but NO Build.bat — the stat probe
    // fails and the handler returns before spawnSync is ever reached.
    const engine = makeDir();
    mkdirSync(join(engine, "Engine", "Build", "BatchFiles"), { recursive: true });
    process.env.UNREAL_ENGINE_ROOT = engine;
    const r: any = await buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx);
    expect(r.success).toBe(false);
    expect(r.error_code).toBe("invalid_argument");
    expect(r.error).toContain("Unreal engine not located");
  });
});

/** A project root with one Game.uproject + an engine root whose Build.bat is
 *  `bat` (raw batch text). Sets UNREAL_ENGINE_ROOT. Returns the project root. */
function arrangeFakeEngine(bat: string): { root: string; engine: string } {
  const root = makeDir();
  writeFileSync(join(root, "Game.uproject"), "{}");
  const engine = makeDir();
  const batDir = join(engine, "Engine", "Build", "BatchFiles");
  mkdirSync(batDir, { recursive: true });
  writeFileSync(join(batDir, "Build.bat"), bat.replace(/\n/g, "\r\n"));
  process.env.UNREAL_ENGINE_ROOT = engine;
  return { root, engine };
}

/** Echo the arguments, sleep ~`seconds` (ping is the stock no-input sleep), exit 0. */
function sleepingBat(seconds: number, marker?: string): string {
  return (
    "@echo off\n" +
    (marker ? `echo ran> "${marker}"\n` : "") +
    "echo FAKE-UBT ARGS: %*\n" +
    `ping -n ${seconds + 1} 127.0.0.1 >nul\n` +
    "exit /b 0\n"
  );
}

describe("editor_build_game_target build lock / -NoUBA / async spawn (GAP-067)", () => {
  covers("editor_build_game_target");

  test("lock held by another live build: refused with engine_busy + holder, Build.bat never runs", async () => {
    lockTest.setPidAlive(() => true);
    acquire({ pid: 424242, target: "OtherEditor Win64 Development", label: "build-editor:OtherEditor" });
    const marker = join(makeDir(), "ran.txt");
    const { root } = arrangeFakeEngine(sleepingBat(1, marker));
    const r: any = await buildGameTargetTool().handler(
      { project_root: root, target: "", use_uba: false },
      ctx,
    );
    expect(r.success).toBe(false);
    expect(r.error_code).toBe("engine_busy");
    expect(r.build_in_progress).toBe(true);
    expect(r.holder.pid).toBe(424242);
    expect(r.error).toContain("build-editor:OtherEditor");
    expect(r.error_hint).toContain("build_status");
    expect(existsSync(marker)).toBe(false);
    // The other holder still owns the lock (the refusal did not touch it).
    expect(lockStatus().holder?.pid).toBe(424242);
  });

  test.skipIf(process.platform !== "win32")("default command carries -NoUBA; lock is held by this server during the build and released after", async () => {
    const { root } = arrangeFakeEngine(sleepingBat(2));
    const run = buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx) as Promise<any>;
    // While the child runs, the lock names this server process and the tool.
    await new Promise((res) => setTimeout(res, 500));
    const during = lockStatus();
    expect(during.in_progress).toBe(true);
    expect(during.holder?.pid).toBe(process.pid);
    expect(during.holder?.label).toBe("editor_build_game_target:Game");
    expect(during.holder?.target).toBe("Game Win64 Development");
    const r = await run;
    expect(r.success).toBe(true);
    expect(r.output).toContain("FAKE-UBT ARGS:");
    expect(r.output).toContain("-waitmutex -NoUBA");
    expect(lockStatus().in_progress).toBe(false);
  }, 30_000);

  test.skipIf(process.platform !== "win32")("use_uba:true omits -NoUBA", async () => {
    const { root } = arrangeFakeEngine(sleepingBat(0));
    const r: any = await buildGameTargetTool().handler({ project_root: root, target: "", use_uba: true }, ctx);
    expect(r.success).toBe(true);
    expect(r.output).toContain("-waitmutex");
    expect(r.output).not.toContain("-NoUBA");
  }, 30_000);

  test.skipIf(process.platform !== "win32")("a second call while this server's own build runs is refused, not run alongside", async () => {
    const { root } = arrangeFakeEngine(sleepingBat(2));
    const first = buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx) as Promise<any>;
    await new Promise((res) => setTimeout(res, 300));
    const second: any = await buildGameTargetTool().handler(
      { project_root: root, target: "", use_uba: false },
      ctx,
    );
    expect(second.success).toBe(false);
    expect(second.error_code).toBe("engine_busy");
    expect(second.holder.pid).toBe(process.pid);
    // The refusal did not release the first call's lock.
    expect(lockStatus().holder?.label).toBe("editor_build_game_target:Game");
    expect((await first).success).toBe(true);
    expect(lockStatus().in_progress).toBe(false);
  }, 30_000);

  test.skipIf(process.platform !== "win32")("failing Build.bat: exit code reported, lock released", async () => {
    const { root } = arrangeFakeEngine("@echo off\necho broken build\nexit /b 6\n");
    const r: any = await buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx);
    expect(r.success).toBe(false);
    expect(r.message).toBe("Build FAILED (exit 6)");
    expect(r.output).toContain("broken build");
    expect(lockStatus().in_progress).toBe(false);
  }, 30_000);

  test.skipIf(process.platform !== "win32")("the server answers GET /status while a build runs (no blocked JS thread)", async () => {
    const server = createServer((req, res) => {
      handleStatusHttp(req, res)
        .then((owned) => {
          if (!owned) res.writeHead(404).end();
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { root } = arrangeFakeEngine(sleepingBat(3));
      let buildDone = false;
      const run = (
        buildGameTargetTool().handler({ project_root: root, target: "", use_uba: false }, ctx) as Promise<any>
      ).then((r) => {
        buildDone = true;
        return r;
      });
      await new Promise((res) => setTimeout(res, 300));
      const res = await fetch(`${base}/status`);
      expect(res.status).toBe(200);
      // The status answer arrived while the ~3 s build was still running.
      expect(buildDone).toBe(false);
      expect((await run).success).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 30_000);
});
