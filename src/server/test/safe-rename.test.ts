/**
 * GAP-133 — `obj.rename(name)` from editor Python closed the editor: when the name is
 * already taken in the outer — in the reported case by a DELETED actor that was still in
 * memory (the undo history held it) — UObject::Rename hits
 * `UE_LOG(LogObj, Fatal, "Renaming an object (…) on top of an existing object (…) is not
 * allowed")` (Obj.cpp:349 in UE 5.7). editor_python_run cannot see inside a script, so the
 * harness offers the safe path instead: UMCPPythonLibrary::RenameObjectChecked and the
 * pre-defined `mcp_rename(obj, new_name)` helper, which refuse a taken name with a reason.
 *
 * Pinned here (the C++ cannot be compiled or run in this suite):
 *   1. The header reflects the function to Python (BlueprintCallable, not InternalUseOnly).
 *   2. The implementation checks the outer for an existing object of that name (garbage
 *      included) and runs the engine's own REN_Test probe BEFORE the real rename, keeps the
 *      outer, and validates the name.
 *   3. The pre-defined Python helper raises RuntimeError on a refusal and returns the object
 *      on success — run against a fake `unreal` when a Python interpreter is available.
 *   4. Plugin protocol 13 names it; the server does not gate it (Python-only).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { buildRegistry } from "../src/register.ts";

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");

const HEADER = read("Public", "MCPPythonLibrary.h");
const IMPL = read("Private", "MCPPythonLibrary.cpp");
const RUNNER = read("Private", "Commands", "MCPPythonRunner.cpp");

/** The Python wrapper source exactly as the runner assembles it (TEXT("…") lines). */
function wrapperLines(): string[] {
  const start = RUNNER.indexOf("static const TCHAR* Lines[] = {");
  const end = RUNNER.indexOf("};", start);
  const lines: string[] = [];
  for (const m of RUNNER.slice(start, end).matchAll(/^\s*TEXT\("(.*)"\),\s*$/gm)) {
    lines.push(m[1]!.replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
  }
  return lines;
}

/** Just the `_mcp_make_helpers` function (def line through its return). */
function helperSource(): string {
  const lines = wrapperLines();
  const from = lines.findIndex((l) => l.startsWith("def _mcp_make_helpers"));
  const to = lines.findIndex((l, i) => i > from && l.startsWith("    return mcp_pie_world"));
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  return lines.slice(from, to + 1).join("\n");
}

const FN = IMPL.slice(IMPL.indexOf("FString UMCPPythonLibrary::RenameObjectChecked"));
const BODY = FN.slice(0, FN.indexOf("\n}\n") + 3);

describe("RenameObjectChecked (C++ source contract)", () => {
  test("the header reflects it to Python", () => {
    expect(HEADER).toMatch(
      /UFUNCTION\(BlueprintCallable, Category = "MCP\|Python"\)\s*\n\s*static FString RenameObjectChecked\(UObject\* Object, const FString& NewName\);/,
    );
  });

  test("looks the name up in the object's own outer, garbage included, before renaming", () => {
    expect(BODY.length).toBeGreaterThan(100);
    // Same outer as the rename (nullptr NewOuter keeps GetOuter()); default exclusion flags,
    // so a destroyed actor waiting for GC is found — the case that crashed.
    expect(BODY).toContain("UObject* const Outer = Object->GetOuter();");
    expect(BODY).toContain("StaticFindObjectFast(nullptr, Outer, FName(*NewName))");
    expect(BODY).toContain("if (Existing && Existing != Object)");
    // A destroyed holder is reported as such, with the recipe.
    expect(BODY).toContain("!IsValid(Existing)");
    expect(BODY).toContain("IsActorBeingDestroyed()");
    expect(BODY).toContain("save and reload the level");
  });

  test("probes with REN_Test, then renames in place with Python's flags — in that order", () => {
    const find = BODY.indexOf("StaticFindObjectFast(");
    const probe = BODY.indexOf("Object->Rename(*NewName, nullptr, REN_Test)");
    const real = BODY.indexOf("Object->Rename(*NewName, nullptr, REN_None)");
    expect(find).toBeGreaterThan(0);
    expect(probe).toBeGreaterThan(find);
    expect(real).toBeGreaterThan(probe);
    // Exactly one real rename, never into another outer.
    expect(BODY.match(/->Rename\(/g)!.length).toBe(2);
    expect(BODY).not.toMatch(/->Rename\([^)]*,\s*(?!nullptr)\w+,/);
  });

  test("validates the object and the name before any lookup", () => {
    const find = BODY.indexOf("StaticFindObjectFast(");
    for (const guard of [
      "if (!Object)",
      "if (!IsValid(Object))",
      "if (NewName.IsEmpty())",
      "NewName.Len() >= NAME_SIZE",
      "FName::IsValidXName(NewName, INVALID_OBJECTNAME_CHARACTERS, &InvalidReason)",
      "Object->GetName().Equals(NewName, ESearchCase::CaseSensitive)",
    ]) {
      const at = BODY.indexOf(guard);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(find);
    }
  });

  test("stays under the 600-line rule", () => {
    expect(IMPL.split("\n").length).toBeLessThanOrEqual(600);
    expect(RUNNER.split("\n").length).toBeLessThanOrEqual(600);
  });
});

describe("mcp_rename (the pre-defined Python helper)", () => {
  test("is bound into every script's globals next to the other helpers", () => {
    const lines = wrapperLines();
    expect(lines).toContain("    def mcp_rename(obj, new_name):");
    expect(lines).toContain("    return mcp_pie_world, mcp_pie_spawn_actor, mcp_widget_rect, mcp_rename");
    expect(lines).toContain(
      "    _mcp_globals['mcp_pie_world'], _mcp_globals['mcp_pie_spawn_actor'], _mcp_globals['mcp_widget_rect'], _mcp_globals['mcp_rename'] = _mcp_make_helpers(_mcp_unreal)",
    );
    const src = helperSource();
    expect(src.slice(src.indexOf("def mcp_rename"))).toContain("_u.MCPPythonLibrary.rename_object_checked(obj, str(new_name))");
  });

  const python = Bun.which("python") ?? Bun.which("python3");
  test.skipIf(!python)("runs against a fake `unreal`: success returns obj, a refusal raises RuntimeError", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-rename-"));
    try {
      const script = join(dir, "probe.py");
      writeFileSync(script, [
        "import json",
        "calls = []",
        "class Lib:",
        "    @staticmethod",
        "    def rename_object_checked(o, n):",
        "        calls.append((o, n))",
        "        return \"'Taken_1' is already taken\" if n == 'Taken_1' else ''",
        "class U:",
        "    MCPPythonLibrary = Lib",
        helperSource(),
        "_, _, _, rename = _mcp_make_helpers(U)",
        "out = {'ok': rename('the-actor', 'Fresh_2') == 'the-actor'}",
        "try:",
        "    rename('the-actor', 'Taken_1')",
        "    out['raised'] = None",
        "except RuntimeError as e:",
        "    out['raised'] = str(e)",
        "out['calls'] = calls",
        "print(json.dumps(out))",
      ].join("\n"));
      const run = Bun.spawnSync([python!, "-I", script], { stdout: "pipe", stderr: "pipe" });
      expect(run.stderr.toString()).toBe("");
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout.toString())).toEqual({
        ok: true,
        raised: "mcp_rename: 'Taken_1' is already taken",
        calls: [["the-actor", "Fresh_2"], ["the-actor", "Taken_1"]],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plugin protocol 13", () => {
  test("names the helper and the C++ level carries it", () => {
    expect(PLUGIN_PROTOCOL.safeRename).toBe(13);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.safeRename);
  });

  test("editor_python_run tells the caller to use mcp_rename instead of obj.rename", () => {
    const tool = buildRegistry().get("editor_python_run");
    expect(tool).toBeDefined();
    expect(tool!.description).toContain("mcp_rename(obj, new_name)");
    expect(tool!.description).toContain("INSTEAD OF obj.rename(new_name)");
  });
});
