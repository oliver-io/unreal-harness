/**
 * GAP-121 — `scripts/stop-editor.ps1` must find every Unreal process under any
 * "-<Platform>-<Configuration>" image suffix (an engine build named its crash
 * reporter `CrashReportClientEditor-Win64-Development.exe`, which the exact-name
 * list missed), without widening to unrelated processes.
 *
 * The matching rules live in `scripts/_ue-processes.ps1` (functions only, no side
 * effects); this test dot-sources that file in PowerShell and evaluates the
 * functions on fixed names. It never lists or stops a real process.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SCRIPTS = join(import.meta.dir, "../../../scripts");
const HELPER = join(SCRIPTS, "_ue-processes.ps1");

function powershell(): string | null {
  if (process.platform !== "win32") return null;
  for (const exe of ["pwsh", "powershell.exe"]) {
    try {
      const p = Bun.spawnSync([exe, "-NoProfile", "-Command", "exit 0"], { stdout: "ignore", stderr: "ignore" });
      if (p.exitCode === 0) return exe;
    } catch {
      /* not on PATH — try the next one */
    }
  }
  return null;
}
const PS = powershell();

/** Evaluate `fn` on each input in one PowerShell process; returns name → bool. */
function evaluate(fn: string, names: string[], extra = ""): Record<string, boolean> {
  const list = names.map((n) => `'${n.replace(/'/g, "''")}'`).join(",");
  const script =
    `. '${HELPER.replace(/'/g, "''")}'; $o = [ordered]@{}; ` +
    `foreach ($n in @(${list})) { $o[$n] = [bool](${fn} $n ${extra}) }; $o | ConvertTo-Json -Compress`;
  const p = Bun.spawnSync([PS!, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (p.exitCode !== 0) throw new Error(`powershell failed: ${p.stderr.toString()}`);
  return JSON.parse(p.stdout.toString());
}

describe.skipIf(!PS)("UE process image matching (GAP-121)", () => {
  test("every UE-unique image matches, bare or with a platform/configuration suffix", () => {
    const names = [
      "CrashReportClientEditor-Win64-Development", // the reported leftover
      "CrashReportClientEditor-Win64-Development.exe",
      "CrashReportClientEditor",
      "CrashReportClient",
      "CrashReportClient-Win64-Shipping",
      "UnrealEditor",
      "UnrealEditor-Cmd",
      "UnrealEditor-Win64-DebugGame",
      "UnrealEditor-Win64-DebugGame-Cmd",
      "ShaderCompileWorker",
      "ShaderCompileWorker-Win64-Debug",
      "UnrealLightmass",
      "InterchangeWorker",
      "unrealeditor", // Windows image names are case-insensitive
    ];
    const got = evaluate("Test-UnrealUniqueImageName", names);
    expect(Object.entries(got).filter(([, v]) => !v).map(([k]) => k)).toEqual([]);
  });

  test("unrelated processes and look-alike names do not match", () => {
    const names = [
      "chrome",
      "Code",
      "bun",
      "pwsh",
      "explorer",
      "EpicGamesLauncher",
      "EpicWebHelper", // shared: only the path-filtered branch may take it
      "crashpad_handler",
      "UnrealEditorFoo", // a different program that merely starts with the base name
      "CrashReportClientX",
      "MyUnrealEditor",
      "",
    ];
    const got = evaluate("Test-UnrealUniqueImageName", names);
    expect(Object.entries(got).filter(([, v]) => v).map(([k]) => k)).toEqual([]);
  });

  test("shared images match by base or suffix, and only under the engine root", () => {
    const shared = evaluate("Test-UnrealSharedImageName", [
      "EpicWebHelper",
      "EpicWebHelper-Win64-Development",
      "crashpad_handler",
      "chrome",
    ]);
    expect(shared).toEqual({
      EpicWebHelper: true,
      "EpicWebHelper-Win64-Development": true,
      crashpad_handler: true,
      chrome: false,
    });
    const under = evaluate(
      "Test-PathUnderEngineRoot -EngineRoot 'D:\\UE_5.7' -Path",
      [
        "D:\\UE_5.7\\Engine\\Binaries\\Win64\\EpicWebHelper.exe",
        "d:/ue_5.7/Engine/Binaries/Win64/crashpad_handler.exe",
        "D:\\UE_5.7_old\\Engine\\Binaries\\Win64\\EpicWebHelper.exe", // sibling dir, not under the root
        "C:\\Program Files\\Google\\Chrome\\Application\\crashpad_handler.exe",
        "",
      ],
    );
    expect(Object.values(under)).toEqual([true, true, false, false, false]);
  });
});

describe("stop-editor.ps1 uses the shared matcher, not an exact-name list", () => {
  const script = readFileSync(join(SCRIPTS, "stop-editor.ps1"), "utf8");

  test("dot-sources _ue-processes.ps1 and filters by Test-UnrealUniqueImageName", () => {
    expect(script).toContain('. (Join-Path $PSScriptRoot "_ue-processes.ps1")');
    expect(script).toContain("Test-UnrealUniqueImageName $_.ProcessName");
    expect(script).toContain("Test-UnrealSharedImageName $_.ProcessName");
    expect(script).toContain("Test-PathUnderEngineRoot -Path $_.Path -EngineRoot $engine");
  });

  test("no exact-name Get-Process lookups remain", () => {
    expect(script).not.toMatch(/Get-Process\s+-Name/);
  });
});
