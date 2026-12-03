/**
 * GAP-115 — scripts could not locate on-screen UMG widgets: `widget.get_cached_geometry()`
 * read through `unreal.SlateLibrary.*` returned zero rects from editor_python_run (a
 * consumer project's verification passes 5, 10 and 13), so clicks were placed from
 * screenshot coordinates. The fix reads the geometry in C++
 * (UMCPPythonLibrary::GetWidgetGeometry → a USTRUCT of plain reflected values) and
 * editor_python_run pre-defines `mcp_widget_rect(widget)` over it.
 *
 * Pinned here (the C++ cannot be compiled or run in this suite):
 *   1. The header declares the struct's reflected fields and the reflected function.
 *   2. The implementation reads the Slate widget's tick-space geometry in C++ and maps
 *      desktop pixels to PIE-viewport pixels with the exact inverse of pie_send_mouse.
 *   3. The Python helper the runner pre-defines reads only fields the struct exposes
 *      (UE Python names: `b` prefix dropped, snake_case) — and, when a Python
 *      interpreter is available, actually runs against a fake `unreal` and returns the
 *      documented dict.
 *   4. Plugin protocol 8 names it.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");

const HEADER = read("Public", "MCPPythonLibrary.h");
const IMPL = read("Private", "MCPPythonLibrary.cpp");
const RUNNER = read("Private", "Commands", "MCPPythonRunner.cpp");
const MOUSE = read("Private", "Commands", "MCPPieInput_Mouse.cpp");

/** The FMCPWidgetGeometry UPROPERTY names, in declaration order. */
function structFields(): string[] {
  const body = HEADER.slice(HEADER.indexOf("struct UNREALMCP_API FMCPWidgetGeometry"));
  const end = body.indexOf("};");
  const fields: string[] = [];
  const re = /UPROPERTY\([^)]*\)\s*\n\s*[\w:<>]+\s+(\w+)\s*[=;]/g;
  for (const m of body.slice(0, end).matchAll(re)) fields.push(m[1]!);
  return fields;
}

/** UE Python's name for a reflected property: bool `b` prefix dropped, then snake_case. */
function pythonName(field: string): string {
  const stripped = /^b[A-Z]/.test(field) ? field.slice(1) : field;
  return stripped.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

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

describe("GetWidgetGeometry (C++ source contract)", () => {
  test("the header reflects the struct and the function", () => {
    expect(HEADER).toMatch(/USTRUCT\(BlueprintType\)\s*\nstruct UNREALMCP_API FMCPWidgetGeometry/);
    expect(HEADER).toMatch(/UFUNCTION\(BlueprintCallable[^)]*\)\s*\n\s*static FMCPWidgetGeometry GetWidgetGeometry\(UWidget\* Widget\);/);
    expect(structFields()).toEqual([
      "bHasSlateWidget", "bLaidOut", "LocalSize", "DesiredSize", "ScreenPosition", "ScreenSize",
      "bHasPieViewport", "ViewportPosition", "ViewportSize", "ViewportCenter", "bCenterInViewport", "Note",
    ]);
    // No FGeometry crosses into Python on this path: the struct holds plain values only.
    const body = HEADER.slice(HEADER.indexOf("struct UNREALMCP_API FMCPWidgetGeometry"));
    expect(body.slice(0, body.indexOf("};"))).not.toMatch(/\bFGeometry\s+\w+\s*[;=]/);
  });

  test("reads the Slate widget's tick-space geometry in C++", () => {
    const fn = IMPL.slice(IMPL.indexOf("FMCPWidgetGeometry UMCPPythonLibrary::GetWidgetGeometry"));
    expect(fn).toContain("Widget->GetCachedWidget()");
    expect(fn).toContain("Slate->GetTickSpaceGeometry()");
    expect(fn).toContain("Slate->GetDesiredSize()");
    // A null widget and a widget with no Slate widget both answer with a reason, never crash.
    expect(fn.indexOf("if (!Widget)")).toBeLessThan(fn.indexOf("Widget->GetCachedWidget()"));
    expect(fn).toContain("if (!Slate.IsValid())");
  });

  test("viewport pixels are the exact inverse of pie_send_mouse's viewport mapping", () => {
    // pie_send_mouse: ScreenPos = AbsPos + (X / ViewportSize.X * AbsSize.X, Y / ViewportSize.Y * AbsSize.Y)
    expect(MOUSE).toContain("const FGeometry& Geometry = Pie.Widget->GetTickSpaceGeometry();");
    expect(MOUSE).toContain("ScreenPos = AbsPos + FVector2D(X / ViewportSize.X * AbsSize.X, Y / ViewportSize.Y * AbsSize.Y);");
    const fn = IMPL.slice(IMPL.indexOf("FMCPWidgetGeometry UMCPPythonLibrary::GetWidgetGeometry"));
    expect(fn).toContain("MCPPieInput::Internal::FindPieViewport(Pie) && Pie.HasSlateViewport()");
    expect(fn).toContain("Pie.Widget->GetTickSpaceGeometry()");
    expect(fn).toContain("Pie.SceneViewport->GetSizeXY()");
    expect(fn).toContain("PixelsPerDesktop(ViewportPixels.X / ViewportAbsSize.X, ViewportPixels.Y / ViewportAbsSize.Y)");
    expect(fn).toContain("Out.ViewportPosition = (Out.ScreenPosition - ViewportAbsPos) * PixelsPerDesktop;");
    expect(fn).toContain("Out.ViewportSize = Out.ScreenSize * PixelsPerDesktop;");
    // pie_send_mouse accepts x in [0, width), y in [0, height).
    expect(fn).toContain("Out.ViewportCenter.X < ViewportPixels.X && Out.ViewportCenter.Y < ViewportPixels.Y");
  });

  test("stays under the 600-line rule", () => {
    expect(IMPL.split("\n").length).toBeLessThanOrEqual(600);
    expect(RUNNER.split("\n").length).toBeLessThanOrEqual(600);
  });
});

describe("mcp_widget_rect (the pre-defined Python helper)", () => {
  test("is bound into every script's globals next to the PIE helpers", () => {
    const lines = wrapperLines();
    expect(lines).toContain("    def mcp_widget_rect(widget):");
    expect(lines).toContain("    return mcp_pie_world, mcp_pie_spawn_actor, mcp_widget_rect, mcp_rename");
    expect(lines).toContain(
      "    _mcp_globals['mcp_pie_world'], _mcp_globals['mcp_pie_spawn_actor'], _mcp_globals['mcp_widget_rect'], _mcp_globals['mcp_rename'] = _mcp_make_helpers(_mcp_unreal)",
    );
  });

  test("reads only properties the struct reflects (UE Python names)", () => {
    const exposed = new Set(structFields().map(pythonName));
    const src = helperSource();
    const fn = src.slice(src.indexOf("def mcp_widget_rect"));
    expect(fn).toContain("_u.MCPPythonLibrary.get_widget_geometry(widget)");
    const used = [...fn.matchAll(/_g\.(\w+)/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(0);
    for (const name of used) expect(exposed.has(name)).toBe(true);
    // Every field reaches the caller.
    for (const name of exposed) expect(used).toContain(name);
  });

  const python = Bun.which("python") ?? Bun.which("python3");
  test.skipIf(!python)("runs against a fake `unreal` and returns the documented dict", () => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-widget-rect-"));
    try {
      const script = join(dir, "probe.py");
      writeFileSync(script, [
        "import json",
        "class V:",
        "    def __init__(self, x, y): self.x, self.y = x, y",
        "class G:",
        "    has_slate_widget = True; laid_out = True",
        "    local_size = V(200.0, 50.0); desired_size = V(180.0, 40.0)",
        "    screen_position = V(1100.0, 640.0); screen_size = V(300.0, 75.0)",
        "    has_pie_viewport = True",
        "    viewport_position = V(100.0, 40.0); viewport_size = V(300.0, 75.0)",
        "    viewport_center = V(250.0, 77.5); center_in_viewport = True; note = ''",
        "seen = []",
        "class Lib:",
        "    @staticmethod",
        "    def get_widget_geometry(w): seen.append(w); return G()",
        "    @staticmethod",
        "    def get_pie_world(): return None",
        "class U:",
        "    MCPPythonLibrary = Lib",
        helperSource(),
        "_, _, rect, _ = _mcp_make_helpers(U)",
        "out = rect('the-widget')",
        "assert seen == ['the-widget'], seen",
        "print(json.dumps(out, sort_keys=True))",
      ].join("\n"));
      const run = Bun.spawnSync([python!, "-I", script], { stdout: "pipe", stderr: "pipe" });
      expect(run.stderr.toString()).toBe("");
      expect(run.exitCode).toBe(0);
      expect(JSON.parse(run.stdout.toString())).toEqual({
        center_in_viewport: true,
        desired_size: [180, 40],
        has_pie_viewport: true,
        has_slate_widget: true,
        laid_out: true,
        local_size: [200, 50],
        note: "",
        screen: { x: 1100, y: 640, w: 300, h: 75 },
        viewport: { x: 100, y: 40, w: 300, h: 75 },
        viewport_center: [250, 77.5],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plugin protocol 8", () => {
  test("names the helper and the C++ level carries it", () => {
    expect(PLUGIN_PROTOCOL.widgetGeometry).toBe(8);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.widgetGeometry);
  });
});
