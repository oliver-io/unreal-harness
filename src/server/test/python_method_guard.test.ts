/**
 * GAP-138 — an editor crash inside python311.dll at the START of a later, unrelated
 * `editor_python_run` call, after a script had kept a function of an unreal class in a name
 * (`read = unreal.MCPPythonLibrary.read_render_target_samples_hex`).
 *
 * Cause (engine, UE 5.7 PythonScriptPlugin): the object handed out for a static function of
 * an unreal class (type "builtin_function_or_method_with_closure", 40 bytes) has
 * PyCFunction_Type as its type's base (PyMethodWithClosure.cpp:483) and inherits that type's
 * weak-reference list offset, 40 — the first byte after the object. Python's cyclic collector
 * reads that slot for every collected object whose type supports weak references. Kept in a
 * script's names, the object is part of the runner wrapper's reference cycle and is collected
 * some call later.
 *
 * The runner's wrapper withdraws the claim once per interpreter (`_mcp_guard_method_type`).
 * Pinned here (the editor is not run in this suite; test/integration/editor.test.ts has the
 * two-call live test):
 *   1. The wrapper defines the guard and calls it right after `import unreal`, before the
 *      script is executed.
 *   2. Run in a real interpreter against a stand-in `unreal`: a healthy type is left alone
 *      ('not needed'); the defect in its measured shape (the engine type's name, the
 *      built-in function type's offset, outside the instance) has the claim withdrawn
 *      ('fixed') and nothing else in the type object changes; any other shape is left alone
 *      and reported; the outcome is kept on `sys`, the work is done once and logged once.
 *   3. The two field indices the guard relies on (4 = tp_basicsize, 26 = tp_weaklistoffset)
 *      read back `__basicsize__` / `__weakrefoffset__` on this interpreter's own types.
 *   4. USAGE states the rule and names `sys._mcp_method_type_guard`.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const RUNNER = readFileSync(
  join(ROOT, "src", "Plugin", "UnrealMCP", "Source", "UnrealMCP", "Private", "Commands", "MCPPythonRunner.cpp"),
  "utf8",
);
const USAGE = readFileSync(join(ROOT, "docs", "USAGE.md"), "utf8");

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

function guardSource(): string {
  const lines = wrapperLines();
  const from = lines.findIndex((l) => l.startsWith("def _mcp_guard_method_type"));
  const to = lines.findIndex((l, i) => i > from && l === "    return _st");
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from);
  return lines.slice(from, to + 1).join("\n");
}

describe("the wrapper's guard for functions of unreal classes (GAP-138)", () => {
  test("is defined, and called after `import unreal` and before the script runs", () => {
    const lines = wrapperLines();
    const def = lines.findIndex((l) => l.startsWith("def _mcp_guard_method_type(_u):"));
    const imp = lines.findIndex((l) => l === "    import unreal as _mcp_unreal");
    const call = lines.findIndex((l) => l === "    _mcp_guard_method_type(_mcp_unreal)");
    const exec = lines.findIndex((l) => l.includes("exec(compile(_mcp_src"));
    expect(def).toBeGreaterThanOrEqual(0);
    expect(imp).toBeGreaterThan(def);
    expect(call).toBe(imp + 1);
    expect(exec).toBeGreaterThan(call);
  });

  test("writes only after the field indices read back correctly, and only the one field", () => {
    const src = guardSource();
    expect(src).toContain("_T.__name__ != 'builtin_function_or_method_with_closure' or _T.__weakrefoffset__ != _t.BuiltinFunctionType.__weakrefoffset__");
    expect(src).toContain("_T.__weakrefoffset__ > 0 and _T.__weakrefoffset__ + _p > _T.__basicsize__");
    expect(src).toContain("_rd(_r, 4) == _r.__basicsize__ and _rd(_r, 26) == _r.__weakrefoffset__");
    expect(src.split(".value = ").length - 1).toBe(1);
    expect(src).toContain("_c.c_ssize_t.from_address(id(_T) + 26 * _p).value = 0");
    expect(src).toContain("_mcp_sys.__dict__['_mcp_method_type_guard'] = _st");
  });

  const python = Bun.which("python") ?? Bun.which("python3");
  test.skipIf(!python)("in a real interpreter: healthy type left alone, a claim outside the instance withdrawn, done once", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-guard-"));
    try {
      const script = join(dir, "guard.py");
      writeFileSync(
        script,
        [
          "import sys as _mcp_sys, ctypes, gc, json, types",
          "gc.disable()",
          guardSource(),
          "P = ctypes.sizeof(ctypes.c_void_p)",
          "def field(t, k): return ctypes.c_ssize_t.from_address(id(t) + k * P).value",
          "out = {}",
          // 3. the indices on this interpreter's own types
          "out['indices'] = all(field(t, 4) == t.__basicsize__ and field(t, 26) == t.__weakrefoffset__ for t in (types.FunctionType, types.BuiltinFunctionType, type, dict, int, list))",
          // a healthy stand-in: an ordinary built-in function
          "logs = []",
          "class Lib: get_engine_version = len",
          "class U:",
          "    SystemLibrary = Lib",
          "    log = staticmethod(lambda m: logs.append(('log', m)))",
          "    log_warning = staticmethod(lambda m: logs.append(('warning', m)))",
          "out['healthy'] = _mcp_guard_method_type(U)",
          "out['healthy_kept'] = _mcp_sys._mcp_method_type_guard",
          "out['builtin_offset_untouched'] = types.BuiltinFunctionType.__weakrefoffset__ == field(types.BuiltinFunctionType, 26) and types.BuiltinFunctionType.__weakrefoffset__ > 0",
          // done once: a second call answers from sys without looking at its argument
          "out['once'] = _mcp_guard_method_type(None)",
          "out['healthy_logs'] = len(logs)",
          // a defective stand-in: a type of the engine's name whose weak-reference slot is claimed at the first byte after the instance
          "del _mcp_sys._mcp_method_type_guard",
          "builtin_function_or_method_with_closure = type('builtin_function_or_method_with_closure', (), {'__slots__': ()})",
          "T = builtin_function_or_method_with_closure",
          "inst = T()",
          // another shape first: the slot claimed at the first byte after the instance, which is not the built-in function type's offset
          "ctypes.c_ssize_t.from_address(id(T) + 26 * P).value = T.__basicsize__",
          "class LibO: get_engine_version = inst",
          "class UO(U): SystemLibrary = LibO",
          "out['odd_shape'] = T.__weakrefoffset__ != types.BuiltinFunctionType.__weakrefoffset__",
          "out['odd'] = _mcp_guard_method_type(UO)",
          "out['odd_offset_kept'] = T.__weakrefoffset__ == T.__basicsize__",
          "out['odd_logs'] = [k for k, m in logs]",
          "out['odd_again'] = _mcp_guard_method_type(UO)",
          "out['odd_logs_after_second_call'] = len(logs)",
          "del _mcp_sys._mcp_method_type_guard; logs.clear()",
          // the measured shape: the built-in function type's offset, outside the instance
          "ctypes.c_ssize_t.from_address(id(T) + 26 * P).value = types.BuiltinFunctionType.__weakrefoffset__",
          "out['defect_set'] = T.__weakrefoffset__ > T.__basicsize__ - P and T.__name__ == 'builtin_function_or_method_with_closure'",
          "before = [field(T, k) for k in range(0, 40)]",
          "class Lib2: get_engine_version = inst",
          "class U2(U): SystemLibrary = Lib2",
          "out['defective'] = _mcp_guard_method_type(U2)",
          "out['offset_after'] = T.__weakrefoffset__",
          "out['fixed_logs'] = [k for k, m in logs]",
          "out['fixed_log_names_it'] = all('GAP-138' in m and m.endswith('fixed') for k, m in logs)",
          "after = [field(T, k) for k in range(0, 40)]",
          // field 0 is the reference count; 26 is the one the guard writes; in 21 (tp_flags) Python's own attribute cache
          // sets and clears Py_TPFLAGS_VALID_VERSION_TAG (bit 19) as attributes are looked up
          "out['other_fields_changed'] = [k for k in range(40) if k != 0 and (before[k] ^ after[k]) & ~((1 << 19) if k == 21 else 0)]",
          // a type of the name that takes weak references properly is healthy and is not touched
          "del _mcp_sys._mcp_method_type_guard",
          "W = type('builtin_function_or_method_with_closure', (), {'__slots__': ('__weakref__',)})",
          "w_before = (W.__weakrefoffset__, field(W, 26))",
          "class Lib3: get_engine_version = W()",
          "class U3: SystemLibrary = Lib3",
          "out['inside'] = _mcp_guard_method_type(U3)",
          "out['inside_offset_kept'] = (W.__weakrefoffset__, field(W, 26)) == w_before",
          // no SystemLibrary at all: reported, never raised
          "del _mcp_sys._mcp_method_type_guard",
          "class U4: pass",
          "out['absent'] = _mcp_guard_method_type(U4)",
          "print(json.dumps(out))",
        ].join("\n"),
      );
      const run = Bun.spawnSync([python!, "-I", script], { stdout: "pipe", stderr: "pipe" });
      expect(run.stderr.toString()).toBe("");
      const out = JSON.parse(run.stdout.toString());
      expect(out.indices).toBe(true);
      expect(out.healthy).toBe("not needed");
      expect(out.healthy_kept).toBe("not needed");
      expect(out.builtin_offset_untouched).toBe(true);
      expect(out.once).toBe("not needed");
      expect(out.healthy_logs).toBe(0);
      expect(out.odd_shape).toBe(true);
      expect(out.odd).toStartWith("left alone: builtin_function_or_method_with_closure");
      expect(out.odd_offset_kept).toBe(true);
      expect(out.odd_logs).toEqual(["warning"]);
      expect(out.odd_again).toBe(out.odd);
      expect(out.odd_logs_after_second_call).toBe(1);
      expect(out.defect_set).toBe(true);
      expect(out.defective).toBe("fixed");
      expect(out.offset_after).toBe(0);
      expect(out.fixed_logs).toEqual(["log"]);
      expect(out.fixed_log_names_it).toBe(true);
      expect(out.other_fields_changed).toEqual([26]);
      expect(out.inside).toBe("not needed");
      expect(out.inside_offset_kept).toBe(true);
      expect(out.absent).toStartWith("failed: AttributeError");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("USAGE states the rule and where the outcome is kept", () => {
    expect(USAGE).toContain("Do not keep a function of an unreal class in a name");
    expect(USAGE).toContain("only when the defect has exactly the measured shape");
    expect(USAGE).toContain("sys._mcp_method_type_guard");
    expect(USAGE).toContain("GAP-138");
  });
});
