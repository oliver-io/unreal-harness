/**
 * GAP-132 — UMG tooltips in PIE: pie_tooltip_read / pie_tooltip_show / pie_tooltip_capture /
 * pie_tooltip_hide. Pinned without an editor:
 *
 *   1. registry: four `pie` tools; read + capture read-only; show + hide state-changing with no
 *      dry run (both dry-run blocklists, the gate refuses dry_run:true); none PIE-blocked;
 *   2. validation: exactly one of widget_name / widget_path (refused before anything is sent,
 *      not even mcp_status); schema bounds on index / duration_ms / subtree;
 *   3. the wire: payloads, defaults, empty keys omitted;
 *   4. the protocol gate: below plugin protocol 12 every tool is refused with feature_disabled
 *      and nothing is sent; the C++ declares 12;
 *   5. the C++ source contract (read, not compiled): bridge routing, the engine spawn path, the
 *      interactive hold and its release paths, no AsWidget on a delegate tooltip, the
 *      renderer read-back capture, duration bounds mirrored, files ≤ 600 lines.
 *
 * What the tooltip looks like needs a live editor: the LIVE CHECK steps in docs/BUGS.md GAP-132.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UnrealConnection } from "../src/bridge/connection.ts";
import { DRY_RUN_UNSUPPORTED, isPieBlocked } from "../src/bridge/gates.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { TOOLTIP_DURATION_MS } from "../src/domains/pie_tooltip.ts";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";

const registry = buildRegistry();
const TOOLS = ["pie_tooltip_read", "pie_tooltip_show", "pie_tooltip_capture", "pie_tooltip_hide"];

type Wire = { type: string; params: Record<string, unknown> };

function startBridge(protocol: number) {
  const received: Wire[] = [];
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        for (const line of new TextDecoder().decode(data).split("\n")) {
          if (!line.trim()) continue;
          let msg: Wire;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.type === "mcp_status") {
            socket.write(JSON.stringify({ status: "success", result: { ready: true, protocol } }) + "\n");
            continue;
          }
          received.push(msg);
          socket.write(JSON.stringify({ status: "success", result: { ok: true } }) + "\n");
        }
      },
    },
  });
  return { port: server.port, received, stop: () => server.stop(true) };
}

let bridge: ReturnType<typeof startBridge> | undefined;
afterEach(() => {
  bridge?.stop();
  bridge = undefined;
});

async function runTool(name: string, raw: Record<string, unknown>, conn: UnrealConnection): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

describe("pie_tooltip tools: registry", () => {
  test("four pie tools; read and capture read-only; show and hide refuse dry_run; none PIE-blocked", () => {
    for (const name of TOOLS) {
      const def = registry.get(name)!;
      expect(def).toBeDefined();
      expect(def.domain).toBe("pie");
      expect(def.command).toBe(name);
      expect(isPieBlocked(name)).toBe(false);
    }
    for (const name of ["pie_tooltip_read", "pie_tooltip_capture"]) {
      expect(registry.get(name)!.annotations?.readOnlyHint).toBe(true);
      expect(DRY_RUN_UNSUPPORTED.has(name)).toBe(false);
      expect("dry_run" in registry.get(name)!.input.shape).toBe(false);
    }
    for (const name of ["pie_tooltip_show", "pie_tooltip_hide"]) {
      expect(registry.get(name)!.annotations?.readOnlyHint).not.toBe(true);
      expect(DRY_RUN_UNSUPPORTED.has(name)).toBe(true);
      expect("dry_run" in registry.get(name)!.input.shape).toBe(true);
    }
  });

  test("descriptions say how to see a tooltip and what the hold costs", () => {
    const show = registry.get("pie_tooltip_show")!.description;
    expect(show).toContain("SpawnToolTip");
    expect(show).toContain("pie_tooltip_capture");
    expect(show).toContain("editor_screenshot and pie_capture_from_pose do not include");
    expect(show).toContain("takes mouse input");
    expect(registry.get("pie_tooltip_read")!.description).toContain("delegate_widget");
    expect(registry.get("pie_tooltip_capture")!.description).toContain("retry_after_ms");
  });
});

describe("pie_tooltip tools: validation", () => {
  test("exactly one of widget_name / widget_path — refused before anything is sent", async () => {
    bridge = startBridge(12);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    for (const name of ["pie_tooltip_read", "pie_tooltip_show"]) {
      for (const args of [{}, { widget_name: "A", widget_path: "B/A" }, { widget_name: "  " }, { widget_path: "//" }]) {
        const env = await runTool(name, args, conn);
        expect(env.status).toBe("error");
        expect(env.error_code).toBe("invalid_argument");
        expect(env.error).toContain("exactly one");
      }
    }
    expect(bridge.received.length).toBe(0);
  });

  test("schema bounds: index, duration_ms, subtree", () => {
    const read = registry.get("pie_tooltip_read") as ToolDef;
    const show = registry.get("pie_tooltip_show") as ToolDef;
    expect(validateToolArgs(read, { widget_name: "A", index: -1 }).ok).toBe(false);
    expect(validateToolArgs(read, { widget_name: "A", index: 1.5 }).ok).toBe(false);
    expect(validateToolArgs(read, { widget_name: "A", subtree_depth: 9 }).ok).toBe(false);
    expect(validateToolArgs(read, { widget_name: "A", subtree_max_nodes: 0 }).ok).toBe(false);
    expect(validateToolArgs(read, { widget_name: "A", index: 2 }).ok).toBe(true);
    expect(validateToolArgs(show, { widget_name: "A", duration_ms: TOOLTIP_DURATION_MS.min - 1 }).ok).toBe(false);
    expect(validateToolArgs(show, { widget_name: "A", duration_ms: TOOLTIP_DURATION_MS.max + 1 }).ok).toBe(false);
    expect(validateToolArgs(show, { widget_name: "A", duration_ms: TOOLTIP_DURATION_MS.max }).ok).toBe(true);
  });

  test("show and hide refuse dry_run:true with dry_run_unsupported, nothing sent", async () => {
    bridge = startBridge(12);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    for (const [name, args] of [
      ["pie_tooltip_show", { widget_name: "A", dry_run: true }],
      ["pie_tooltip_hide", { dry_run: true }],
    ] as const) {
      const env = await runTool(name, args, conn);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("dry_run_unsupported");
    }
    expect(bridge.received.length).toBe(0);
  });
});

describe("pie_tooltip tools: wire and protocol gate", () => {
  test("payloads: defaults filled, names trimmed, empty keys omitted", async () => {
    bridge = startBridge(12);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    expect((await runTool("pie_tooltip_read", { widget_name: " Btn_Save " }, conn)).status).toBe("success");
    await runTool("pie_tooltip_read", { widget_path: "TabBar/Btn_Save", index: 1, include_unconstructed: true, subtree_depth: 0 }, conn);
    await runTool("pie_tooltip_show", { widget_name: "Btn_Save" }, conn);
    await runTool("pie_tooltip_show", { widget_path: "Btn_Save", duration_ms: 2000 }, conn);
    await runTool("pie_tooltip_capture", {}, conn);
    await runTool("pie_tooltip_capture", { filename: "tip", directory: "C:/out" }, conn);
    await runTool("pie_tooltip_hide", {}, conn);

    expect(bridge.received.map((m) => m.type)).toEqual([
      "pie_tooltip_read",
      "pie_tooltip_read",
      "pie_tooltip_show",
      "pie_tooltip_show",
      "pie_tooltip_capture",
      "pie_tooltip_capture",
      "pie_tooltip_hide",
    ]);
    const p = bridge.received.map((m) => m.params);
    expect(p[0]).toEqual({ widget_name: "Btn_Save", subtree_depth: 2, subtree_max_nodes: 40 });
    expect(p[1]).toEqual({
      widget_path: "TabBar/Btn_Save",
      index: 1,
      include_unconstructed: true,
      subtree_depth: 0,
      subtree_max_nodes: 40,
    });
    expect(p[2]).toEqual({ widget_name: "Btn_Save", duration_ms: TOOLTIP_DURATION_MS.default });
    expect(p[3]).toEqual({ widget_path: "Btn_Save", duration_ms: 2000 });
    expect(p[4]).toEqual({});
    expect(p[5]).toEqual({ filename: "tip", directory: "C:/out" });
    expect(p[6]).toEqual({});
  });

  test("a plugin below protocol 12 is refused with feature_disabled and nothing is sent", async () => {
    bridge = startBridge(11);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    for (const [name, args] of [
      ["pie_tooltip_read", { widget_name: "A" }],
      ["pie_tooltip_show", { widget_name: "A" }],
      ["pie_tooltip_capture", {}],
      ["pie_tooltip_hide", {}],
    ] as const) {
      const env = await runTool(name, args, conn);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("feature_disabled");
      expect(env.error).toContain("needs 12");
    }
    expect(bridge.received.length).toBe(0);
  });
});

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("pie_tooltip tools: C++ source contract", () => {
  const FILES = ["MCPPieTooltip.cpp", "MCPPieTooltip_Read.cpp", "MCPPieTooltip_Hold.cpp", "MCPPieTooltip_Capture.cpp"];
  const SRC = Object.fromEntries(FILES.map((f) => [f, code(read("Private", "Commands", f))]));
  const BRIDGE = read("Private", "MCPBridge.cpp");

  test("the plugin declares protocol 12 and the gate level matches", () => {
    expect(PLUGIN_PROTOCOL.pieTooltip).toBe(12);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.pieTooltip);
  });

  test("the bridge routes the four commands; show and hide are in the C++ dry-run blocklist", () => {
    const handlers: Record<string, string> = {
      pie_tooltip_read: "HandleRead",
      pie_tooltip_show: "HandleShow",
      pie_tooltip_capture: "HandleCapture",
      pie_tooltip_hide: "HandleHide",
    };
    for (const [name, fn] of Object.entries(handlers)) {
      expect(BRIDGE).toMatch(new RegExp(`CommandType == TEXT\\("${name}"\\)\\)\\s*\\{\\s*ResultJson = MCPPieTooltip::${fn}\\(Params\\);`));
    }
    const utils = read("Private", "Commands", "MCPCommonUtils.cpp");
    expect(utils).toContain('TEXT("pie_tooltip_show")');
    expect(utils).toContain('TEXT("pie_tooltip_hide")');
    for (const f of FILES) expect(read("Private", "Commands", f).split("\n").length).toBeLessThanOrEqual(600);
  });

  test("show: the widget's own tooltip through SpawnToolTip, reported interactive, pinned, released", () => {
    const hold = SRC["MCPPieTooltip_Hold.cpp"]!;
    expect(hold).toContain("App.SpawnToolTip(");
    expect(hold).toMatch(/virtual bool IsInteractive\(\) const override \{ return true; \}/);
    expect(hold).toMatch(/OnSetInteractiveWindowLocation\(FVector2D& InOutDesiredLocation\) const override\s*\{\s*InOutDesiredLocation = Anchor;/);
    expect(hold).toMatch(/AsWidget\(\) override \{ return Source->AsWidget\(\); \}/);
    expect(hold).toContain("S.Proxy->OnOpening();");
    // Release paths: expiry, engine replacement, PIE end, editor exit, hide, next show.
    for (const reason of ['"expired"', '"closed_by_engine"', '"pie_ended"', '"editor_exit"', '"hidden"', '"replaced"']) {
      expect(hold).toContain(reason);
    }
    expect(hold).toContain("FEditorDelegates::EndPIE.AddStatic(");
    // Close only a tooltip that is still ours.
    expect(hold).toMatch(/if \(bWasOpen && FSlateApplication::IsInitialized\(\)\)\s*\{\s*FSlateApplication::Get\(\)\.CloseToolTip\(\);/);
    // Bounds mirrored with the server schema.
    expect(hold).toContain(`TooltipDefaultDurationMs = ${TOOLTIP_DURATION_MS.default}.0`);
    expect(hold).toContain(`TooltipMinDurationMs = ${TOOLTIP_DURATION_MS.min}.0`);
    expect(hold).toContain(`TooltipMaxDurationMs = ${TOOLTIP_DURATION_MS.max}.0`);
  });

  test("show pins the window before answering (first show after launch was reported at the screen centre)", () => {
    const hold = SRC["MCPPieTooltip_Hold.cpp"]!;
    const spawn = hold.indexOf("App.SpawnToolTip(");
    const pin = hold.indexOf("Window->MoveWindowTo(Pinned);");
    const report = hold.indexOf('Result->SetObjectField(TEXT("window_screen")');
    // The engine's own interactive-tooltip placement (SlateUser.cpp UpdateTooltip), applied now.
    expect(hold).toContain(
      "App.CalculatePopupWindowPosition(AnchorRect, TipSize, false, FVector2D::ZeroVector, Orient_Vertical, EPopupLayoutMode::ToolTip)",
    );
    expect(spawn).toBeGreaterThan(0);
    expect(pin).toBeGreaterThan(spawn);
    expect(report).toBeGreaterThan(pin);
    // window_screen is read from the window after the pin, not computed.
    expect(hold.slice(pin, report)).toContain("Window->GetPositionInScreen()");
  });

  test("read never builds a delegate tooltip (FDelegateToolTip::AsWidget runs game code)", () => {
    const main = SRC["MCPPieTooltip.cpp"]!;
    const at = main.indexOf("if (bWidgetBound)");
    expect(at).toBeGreaterThan(0);
    expect(main.indexOf("ToolTip->AsWidget()", at)).toBeGreaterThan(main.indexOf("else", at));
    expect(SRC["MCPPieTooltip_Read.cpp"]!).toContain("const bool bDelegate = ProviderUmg && ProviderUmg->ToolTipWidgetDelegate.IsBound();");
    expect(SRC["MCPPieTooltip_Read.cpp"]!).toContain("bDelegate ? FString() : ToolTipTextOf(Provided)");
    // The hover replay is the engine's own walk: interactive windows, enabled status ignored.
    expect(SRC["MCPPieTooltip_Read.cpp"]!).toContain("App.LocateWindowUnderMouse(Center, App.GetInteractiveTopLevelWindows(), true, App.GetUserIndexForMouse())");
  });

  test("capture: renderer read-back of viewport and tooltip window, validated before TakeScreenshot", () => {
    const cap = SRC["MCPPieTooltip_Capture.cpp"]!;
    const validate = cap.indexOf("GeneratePathToWidgetUnchecked(");
    const shoot = cap.indexOf("TakeScreenshot(");
    expect(validate).toBeGreaterThan(0);
    expect(shoot).toBeGreaterThan(validate);
    expect(cap).toContain("CaptureTooltipWidget(Pie.Widget.ToSharedRef()");
    expect(cap).toContain("CaptureTooltipWidget(TipWindow.ToSharedRef()");
    expect(cap).toContain("EMCPErrorCode::WindowNotFound");
    expect(cap).toContain('TEXT("retry_after_ms")');
    expect(cap).toContain("IsPieWindowMinimized()");
  });
});
