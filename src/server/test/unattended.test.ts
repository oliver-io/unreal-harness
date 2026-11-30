/**
 * Unattended mode (docs/USAGE.md §1.15; docs/BUGS.md GAP-105 … GAP-107) — pinned
 * without an editor:
 *
 *   1. the wire: pie_capture_from_pose forwards render / width / height / require_ui
 *      only when given, refuses width-without-height and window+size before sending,
 *      and gates the new parameters on plugin protocol 6; editor_set_unattended is
 *      gated and forwarded;
 *   2. the C++ source contract: the offscreen render path draws the viewport client's
 *      frame into its own target and verifies against the view records THAT draw
 *      appended; the real viewport's world rendering is switched back; require_ui is
 *      refused before the view is touched;
 *   3. the throttle opt-out is the engine's own delegate and no user setting is
 *      written; the PIE window is non-activating; no plugin code brings a window
 *      forward unguarded; pie_send_mouse refuses a minimized PIE window;
 *   4. the launch script's -Unattended refuses -Focus.
 *
 * The behaviour itself (a minimized editor, a frame rate, a PNG) needs a rendering
 * editor: tests/integration/test_unattended.py and the live steps in BUGS.md.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { DRY_RUN_UNSUPPORTED } from "../src/bridge/gates.ts";

const registry = buildRegistry();
const PLUGIN = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
/** Code only: block and line comments dropped, so prose is never matched. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

const UNATTENDED_CPP = code(read("Private", "MCPUnattended.cpp"));
const OFFSCREEN_CPP = code(read("Private", "Commands", "MCPPoseCapture_Offscreen.cpp"));
const DEFERRED_CPP = code(read("Private", "Commands", "MCPPoseCapture_Deferred.cpp"));
const HANDLER_CPP = code(read("Private", "Commands", "MCPAutomationCommands_PoseCapture.cpp"));
const AUTOMATION_CPP = code(read("Private", "Commands", "MCPAutomationCommands.cpp"));
const STATE_H = read("Public", "MCPEditorState.h");

function fakeConn(protocol?: number) {
  const sent: { command: string; params: Record<string, unknown> }[] = [];
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      if (command === "mcp_status") {
        const result: Record<string, unknown> = { ready: true };
        if (protocol !== undefined) result.protocol = protocol;
        return { status: "success", result };
      }
      sent.push({ command, params });
      return { status: "success", result: { status: "captured" } };
    },
  };
  return { conn, sent };
}

async function run(tool: string, raw: Record<string, unknown>, conn: ReturnType<typeof fakeConn>["conn"]): Promise<any> {
  const def = registry.get(tool) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

const POSE = {
  location: { x: 0, y: 0, z: 500 },
  rotation: { pitch: -90, yaw: 0, roll: 0 },
};

describe("pie_capture_from_pose render parameters (wire)", () => {
  test("render / width / height / require_ui are forwarded only when given", async () => {
    const { conn, sent } = fakeConn(PLUGIN_PROTOCOL.unattended);
    await run("pie_capture_from_pose", POSE, conn);
    expect(sent[0]!.params).toEqual({ ...POSE, restore: true });

    await run("pie_capture_from_pose", { ...POSE, render: "offscreen", width: 640, height: 360, require_ui: false }, conn);
    expect(sent[1]!.params).toEqual({
      ...POSE,
      restore: true,
      render: "offscreen",
      width: 640,
      height: 360,
      require_ui: false,
    });
  });

  test("width without height, and a size with render:'window', never reach the editor", async () => {
    const { conn, sent } = fakeConn(PLUGIN_PROTOCOL.unattended);
    const half = await run("pie_capture_from_pose", { ...POSE, width: 640 }, conn);
    expect(half.status).toBe("error");
    expect(half.error_code).toBe("invalid_argument");
    const windowSized = await run("pie_capture_from_pose", { ...POSE, render: "window", width: 640, height: 360 }, conn);
    expect(windowSized.status).toBe("error");
    expect(windowSized.error_code).toBe("invalid_argument");
    for (const bad of [
      { ...POSE, render: "minimized" },
      { ...POSE, width: 32, height: 32 },
      { ...POSE, width: 9000, height: 100 },
      { ...POSE, width: 640.5, height: 360 },
    ]) {
      const refused = await run("pie_capture_from_pose", bad, conn);
      expect(refused.error_code).toBe("invalid_params");
    }
    expect(sent).toEqual([]);
  });

  test("a protocol-5 plugin is refused the parameters it would ignore; plain auto still goes through", async () => {
    for (const args of [
      { render: "offscreen" },
      { render: "window" },
      { width: 640, height: 360 },
      { require_ui: true },
    ]) {
      const { conn, sent } = fakeConn(5);
      const refused = await run("pie_capture_from_pose", { ...POSE, ...args }, conn);
      expect(refused.status).toBe("error");
      expect(refused.error_code).toBe("feature_disabled");
      expect(sent).toEqual([]);
    }
    const { conn, sent } = fakeConn(5);
    await run("pie_capture_from_pose", { ...POSE, render: "auto" }, conn);
    expect(sent.length).toBe(1);
  });

  test("the description promises the fields the C++ writes", () => {
    const description = registry.get("pie_capture_from_pose")!.description;
    for (const field of [
      "render_requested",
      "render_path",
      "switched_to_offscreen",
      "ui_layer_included",
      "window_cloaked",
      "offscreen_size",
      "offscreen_size_source",
      "offscreen_draws",
    ]) {
      expect(description).toContain(field);
      expect(DEFERRED_CPP).toContain(`TEXT("${field}")`);
    }
  });
});

describe("editor_set_unattended (wire)", () => {
  test("it is registered, takes exactly `enabled`, and is forwarded at protocol 6", async () => {
    const def = registry.get("editor_set_unattended")!;
    expect(def.domain).toBe("editor");
    const { conn, sent } = fakeConn(PLUGIN_PROTOCOL.unattended);
    await run("editor_set_unattended", { enabled: true }, conn);
    expect(sent).toEqual([{ command: "editor_set_unattended", params: { enabled: true } }]);
    const missing = await run("editor_set_unattended", {}, conn);
    expect(missing.error_code).toBe("invalid_params");
  });

  test("an older plugin is refused (it does not know the command)", async () => {
    const { conn, sent } = fakeConn(5);
    const refused = await run("editor_set_unattended", { enabled: true }, conn);
    expect(refused.error_code).toBe("feature_disabled");
    expect(sent).toEqual([]);
  });

  test("dry_run is disclosed as unsupported on both sides", () => {
    expect(DRY_RUN_UNSUPPORTED.has("editor_set_unattended")).toBe(true);
    const utils = read("Private", "Commands", "MCPCommonUtils.cpp");
    const list = utils.slice(utils.indexOf("bool FMCPCommonUtils::IsBlockedFromDryRun"));
    expect(code(list.slice(0, list.indexOf("\n}\n")))).toContain('TEXT("editor_set_unattended")');
    expect(code(read("Private", "MCPBridge.cpp"))).toContain('CommandType == TEXT("editor_set_unattended")');
  });

  test("mcp_status and pie_get_state describe the unattended block", () => {
    for (const tool of ["mcp_status", "pie_get_state"]) {
      const description = registry.get(tool)!.description;
      for (const field of ["unattended", "throttled", "harness_override_active", "engine_would_throttle", "fps"]) {
        expect(description).toContain(field);
      }
    }
    for (const field of ["throttled", "harness_override_active", "engine_would_throttle", "all_windows_minimized", "fps", "avg_frame_ms"]) {
      expect(UNATTENDED_CPP).toContain(`TEXT("${field}")`);
    }
  });

  test("the plugin protocol level covers what the server requires", () => {
    const level = Number(STATE_H.match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.unattended);
  });
});

describe("offscreen render path (C++ source contract, GAP-105)", () => {
  test("it draws the viewport client's whole frame into its own dummy viewport", () => {
    expect(OFFSCREEN_CPP).toMatch(/class FOffscreenTargetViewport final : public FDummyViewport/);
    expect(OFFSCREEN_CPP).toContain("GameClient->Draw(Target, &Canvas);");
    // The play world is GWorld for the draw, as when the editor draws the PIE viewport.
    const set = OFFSCREEN_CPP.indexOf("SetPlayInEditorWorld(World)");
    const draw = OFFSCREEN_CPP.indexOf("GameClient->Draw(Target, &Canvas);");
    const restore = OFFSCREEN_CPP.indexOf("RestoreEditorWorld(OldGWorld)");
    expect(set).toBeGreaterThan(0);
    expect(draw).toBeGreaterThan(set);
    expect(restore).toBeGreaterThan(draw);
    // Never SetInitialSize: on a viewport without a window it would create a swap chain.
    expect(OFFSCREEN_CPP).not.toContain("SetInitialSize");
    expect(OFFSCREEN_CPP).toContain("Target->ReadPixels(Pixels");
  });

  test("only the view records the offscreen draw appended are verified", () => {
    expect(OFFSCREEN_CPP).toContain("OutFirstViewRecord = World->CachedViewInfoRenderedLastFrame.Num();");
    expect(DEFERRED_CPP).toMatch(
      /Pending->Offscreen->Draw\(FirstRecord, OffscreenProblem\)\)\s*\{\s*bRendered = ReadRenderedView\(World, Pending->Loc, Pending->Rot, Rendered, FirstRecord\);/,
    );
    const rig = code(read("Private", "Commands", "MCPPoseCapture_Rig.cpp"));
    expect(rig).toContain("for (int32 Index = FMath::Max(FirstRecord, 0); Index < World->CachedViewInfoRenderedLastFrame.Num(); ++Index)");
    // The read-back waits for both: three verified frames AND the minimum draw count.
    expect(DEFERRED_CPP).toContain("Pending->Offscreen->GetDrawCount() >= OffscreenMinDraws");
    expect(DEFERRED_CPP).toContain("const bool bVerified = Pending->VerifiedFrames >= VerifiedFramesNeeded && bEnoughDraws;");
    expect(DEFERRED_CPP).toContain("bGrabbed = Pending->Offscreen->SaveToPng(TempPath, ImageSize, GrabProblem);");
  });

  test("the real viewport's world rendering is switched off for the capture and always switched back", () => {
    // Reference-counted; the game's own value is used for the offscreen draw and restored at the end.
    expect(OFFSCREEN_CPP).toContain("Client->bDisableWorldRendering = true;");
    expect(OFFSCREEN_CPP).toContain("Client->bDisableWorldRendering = S.bOriginal;");
    expect(OFFSCREEN_CPP).toMatch(/FOffscreenRender::~FOffscreenRender\(\)\s*\{\s*Release\(\);/);
    // Every early exit of the deferred tick drops the offscreen render.
    const resets = DEFERRED_CPP.split("Pending->Offscreen.Reset();").length - 1;
    expect(resets).toBeGreaterThanOrEqual(3);
  });

  test("auto picks offscreen for an unusable or cloaked window; require_ui refuses before the view is touched", () => {
    expect(HANDLER_CPP).toMatch(
      /const bool bOffscreen = RenderMode == TEXT\("offscreen"\) \|\|\s*\(RenderMode == TEXT\("auto"\) && \(bHasSize \|\| !Viewport\.bUsable \|\| bCloaked\)\);/,
    );
    const refuseUi = HANDLER_CPP.indexOf("if (bOffscreen && bRequireUi)");
    const swap = HANDLER_CPP.indexOf("PC->SetViewTargetWithBlend(Cam, 0.0f);");
    expect(refuseUi).toBeGreaterThan(0);
    expect(swap).toBeGreaterThan(refuseUi);
    // The window path keeps GAP-100's refusal.
    expect(HANDLER_CPP).toContain("if (!bOffscreen && !Viewport.bUsable)");
    // auto switches mid-capture, window does not.
    expect(DEFERRED_CPP).toContain('Pending->RenderRequested == TEXT("auto") && !Pending->bOffscreen && !Viewport.bUsable');
  });

  test("no pose-capture file exceeds the 600-line rule", () => {
    const dir = join(PLUGIN, "Private", "Commands");
    for (const file of readdirSync(dir).filter((f) => /^MCP(PoseCapture_|AutomationCommands_PoseCapture)/.test(f) && f.endsWith(".cpp"))) {
      expect(readFileSync(join(dir, file), "utf8").split("\n").length).toBeLessThanOrEqual(600);
    }
  });
});

describe("throttle, window activation and focus (C++ source contract, GAP-106/107)", () => {
  test("the throttle opt-out is the engine's own delegate; no editor setting is written", () => {
    expect(UNATTENDED_CPP).toContain("GEditor->ShouldDisableCPUThrottlingDelegates.Add(");
    expect(UNATTENDED_CPP).toMatch(/return bUnattendedEnabled\.load\(\) \|\| bHarnessPie;/);
    expect(UNATTENDED_CPP).not.toMatch(/bThrottleCPUWhenNotForeground\s*=[^=]/);
    expect(UNATTENDED_CPP).not.toContain("GetMutableDefault<UEditorPerformanceSettings>");
    // Startup sources: the env var and the command-line switch.
    expect(UNATTENDED_CPP).toContain('GetEnvironmentVariable(TEXT("UNREAL_MCP_UNATTENDED"))');
    expect(UNATTENDED_CPP).toContain('FParse::Param(FCommandLine::Get(), TEXT("MCPUnattended"))');
    // A pie_start session is unthrottled whether or not the mode is on.
    const req = AUTOMATION_CPP.indexOf("MCPUnattended::NoteHarnessPieRequested();");
    const play = AUTOMATION_CPP.indexOf("GEditor->RequestPlaySession(SessionParams);");
    expect(req).toBeGreaterThan(0);
    expect(play).toBeGreaterThan(req);
  });

  test("the unattended PIE window is shown without activation, unfocused, at the bottom", () => {
    expect(UNATTENDED_CPP).toContain(".ActivationPolicy(EWindowActivationPolicy::Never)");
    expect(UNATTENDED_CPP).toContain(".FocusWhenFirstShown(false)");
    expect(UNATTENDED_CPP).toContain("HWND_BOTTOM");
    expect(UNATTENDED_CPP).toContain("SWP_NOACTIVATE");
    expect(AUTOMATION_CPP).toMatch(
      /if \(!SessionParams\.DestinationSlateViewport\.IsSet\(\) && MCPUnattended::IsEnabled\(\)\)[\s\S]{0,400}SessionParams\.CustomPIEWindow = PieWindow;/,
    );
    // Several clients would share one custom window: the engine default is kept.
    expect(UNATTENDED_CPP).toContain("if (NumClients > 1)");
  });

  test("no plugin code brings a window forward unless unattended mode is off", () => {
    const root = join(PLUGIN, "Private");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".cpp") || entry.name.endsWith(".h")) files.push(full);
      }
    };
    walk(root);
    const offenders: string[] = [];
    for (const file of files) {
      const src = code(readFileSync(file, "utf8"));
      const lines = src.split("\n");
      lines.forEach((line, i) => {
        if (/SetForegroundWindow|HACK_ForceToFront|SetActiveWindow|BringWindowToTop|->BringToFront\(/.test(line)) {
          const context = lines.slice(Math.max(0, i - 3), i + 1).join("\n");
          if (!context.includes("!MCPUnattended::IsEnabled()")) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  test("pie_send_mouse refuses a minimized PIE window instead of clicking the editor", () => {
    // pie_send_mouse lives in MCPPieInput_Mouse.cpp since the GAP-114 split.
    const input = code(read("Private", "Commands", "MCPPieInput_Mouse.cpp"));
    expect(input).toContain('if (bPIEActive && Space != TEXT("screen") && MCPUnattended::IsPieWindowMinimized())');
    expect(input).toContain('Err->SetBoolField(TEXT("requires_visible_window"), true);');
    expect(registry.get("pie_send_mouse")!.description).toContain("requires_visible_window");
  });

  test("launch-editor.ps1 -Unattended sets the mode and refuses -Focus", () => {
    const script = readFileSync(join(import.meta.dir, "../../../scripts/launch-editor.ps1"), "utf8");
    expect(script).toContain("[switch]$Unattended");
    expect(script).toContain('$env:UNREAL_MCP_UNATTENDED = "1"');
    expect(script).toContain('$launchArgs += "-MCPUnattended"');
    expect(script).toMatch(/if \(\$Unattended -and \$Focus\) \{[^}]*exit 1/);
  });
});
