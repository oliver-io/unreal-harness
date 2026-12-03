/**
 * GAP-131 — `pie_start` window size: window_width / window_height open ONE session's PIE window
 * at a chosen client-area size (e.g. a narrow window to check UI wrapping). Pinned without an
 * editor:
 *
 *   1. the wire: both parameters reach the plugin only when given (omitted = exactly the old
 *      payload); the schema and the handler refuse bad values, a lone side, and the
 *      in_viewport combination before anything is sent;
 *   2. the protocol gate: below plugin protocol 11 a size is refused with feature_disabled and
 *      nothing is sent (an older binary would silently open the Play settings' size);
 *   3. the C++ source contract (read, not compiled): the size is set on the session's copy of
 *      the Play settings, never on the CDO; the persistent window fields EndPlayMap writes back
 *      are snapshotted and restored on CancelPIE / ShutdownPIE (and before the next start);
 *      the unattended harness window is sized from the session settings.
 *
 * The window itself needs a live editor: the LIVE CHECK steps in docs/BUGS.md GAP-131.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { __test, snapshot } from "../src/pie/lease.ts";

const registry = buildRegistry();
const PLUGIN = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
/** Code only: block and line comments dropped, so prose is never matched. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

beforeEach(() => __test.reset());
afterAll(() => __test.reset());

function fakeConn(protocol: number) {
  const sent: { command: string; params: Record<string, unknown> }[] = [];
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      if (command === "mcp_status") return { status: "success", result: { ready: true, protocol } };
      if (command === "pie_get_state") return { status: "success", result: { is_running: false } };
      sent.push({ command, params });
      return { status: "success", result: { status: "starting", session_id: "PIE-1" } };
    },
  };
  return { conn, sent };
}

async function run(raw: Record<string, unknown>, protocol: number = PLUGIN_PROTOCOL.pieWindowSize): Promise<{
  env: any;
  sent: { command: string; params: Record<string, unknown> }[];
}> {
  __test.reset();
  const { conn, sent } = fakeConn(protocol);
  const def = registry.get("pie_start") as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return { env: checked.error, sent };
  const env = await def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
  return { env, sent };
}

describe("pie_start window size (wire)", () => {
  test("omitted → the old payload exactly (no window keys)", async () => {
    const { env, sent } = await run({});
    expect(env.status).toBe("success");
    expect(sent).toEqual([{ command: "pie_start", params: {} }]);
  });

  test("both sides are forwarded verbatim, alongside the other parameters", async () => {
    let r = await run({ window_width: 640, window_height: 900 });
    expect(r.env.status).toBe("success");
    expect(r.sent).toEqual([{ command: "pie_start", params: { window_width: 640, window_height: 900 } }]);

    r = await run({ window_width: 64, window_height: 8192, map_path: "/Game/M", net_mode: "standalone" });
    expect(r.sent[0]!.params).toEqual({
      map_path: "/Game/M",
      net_mode: "standalone",
      window_width: 64,
      window_height: 8192,
    });
  });

  test("bad values are refused by the schema before anything is sent", async () => {
    for (const bad of [
      { window_width: 63, window_height: 600 },
      { window_width: 800, window_height: 8193 },
      { window_width: 800.5, window_height: 600 },
      { window_width: "800", window_height: 600 },
      { window_width: 0, window_height: 0 },
    ]) {
      const { env, sent } = await run(bad);
      expect(sent).toHaveLength(0);
      expect(JSON.stringify(env)).toMatch(/invalid/i);
    }
  });

  test("a lone side is invalid_argument, nothing sent", async () => {
    for (const raw of [{ window_width: 800 }, { window_height: 600 }]) {
      const { env, sent } = await run(raw);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("invalid_argument");
      expect(env.error).toContain("go together");
      expect(sent).toHaveLength(0);
    }
  });

  test("with in_viewport it is invalid_argument, nothing sent", async () => {
    const { env, sent } = await run({ window_width: 800, window_height: 600, in_viewport: true });
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("invalid_argument");
    expect(env.error).toContain("in_viewport");
    expect(sent).toHaveLength(0);
  });

  test("a refused start never takes the lease", async () => {
    for (const raw of [{ window_width: 800 }, { window_width: 800, window_height: 600, in_viewport: true }]) {
      await run(raw);
      expect(snapshot().holder).toBeNull();
    }
    await run({ window_width: 640, window_height: 900 }, 10);
    expect(snapshot().holder).toBeNull();
  });
});

describe("pie_start window size (protocol gate)", () => {
  test("a size against a protocol-10 plugin is feature_disabled, nothing sent", async () => {
    const { env, sent } = await run({ window_width: 640, window_height: 900 }, 10);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("feature_disabled");
    expect(env.error).toContain("protocol 10, needs 11");
    expect(sent).toHaveLength(0);
  });

  test("a plain pie_start (and a net-mode-only one) is not gated at 11", async () => {
    let r = await run({}, 10);
    expect(r.env.status).toBe("success");
    r = await run({ net_mode: "listen" }, 10);
    expect(r.env.status).toBe("success");
    expect(r.sent[0]!.params).toEqual({ net_mode: "listen" });
  });

  test("the plugin declares protocol 11 and the gate level matches", () => {
    expect(PLUGIN_PROTOCOL.pieWindowSize).toBe(11);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.pieWindowSize);
  });

  test("the schema documents the parameters and the description names the gap", () => {
    const def = registry.get("pie_start") as ToolDef;
    const shape = (def.input as any).shape;
    for (const key of ["window_width", "window_height"]) {
      expect(shape[key].isOptional()).toBe(true);
      expect(shape[key].description).toContain("64-8192");
    }
    expect(def.description).toContain("GAP-131");
    expect(def.description).toContain("pie_window.client_size");
  });
});

describe("pie_start window size (C++ source contract)", () => {
  const WIN = code(read("Private", "Commands", "MCPPieWindowSize.cpp"));
  const WIN_H = code(read("Private", "Commands", "MCPPieWindowSize.h"));
  const AUTO = code(read("Private", "Commands", "MCPAutomationCommands.cpp"));
  const UNATTENDED = code(read("Private", "MCPUnattended.cpp"));
  const STATE = code(read("Private", "MCPEditorState.cpp"));

  test("the range matches the server schema", () => {
    expect(WIN_H).toContain("constexpr int32 MinSide = 64;");
    expect(WIN_H).toContain("constexpr int32 MaxSide = 8192;");
    expect(WIN).toContain("Value != FMath::RoundToDouble(Value) || Value < MinSide || Value > MaxSide");
    expect(WIN).toContain('TEXT("window_width")');
    expect(WIN).toContain('TEXT("window_height")');
    expect(WIN).toMatch(/if \(bHasWidth != bHasHeight\)/);
    expect(WIN).toMatch(/if \(bInViewport\)\s*\{\s*return FMCPCommonUtils::CreateErrorResponse/);
  });

  test("the size goes on the session copy — the CDO's NewWindowWidth/Height are written only by the restore", () => {
    // Session copy: the given one, or a transient duplicate of the CDO.
    expect(WIN).toContain(
      "FObjectDuplicationParameters DuplicationParams(GetMutableDefault<ULevelEditorPlaySettings>(), GetTransientPackage());",
    );
    expect(WIN).toContain("Settings->NewWindowWidth = Request.Size->X;");
    expect(WIN).toContain("Settings->NewWindowHeight = Request.Size->Y;");
    // No request → the caller's settings pointer unchanged (null = engine copies the CDO, as before).
    expect(WIN).toMatch(/if \(!Request\.IsSet\(\)\)\s*\{\s*return SessionSettings;/);
    expect(AUTO).not.toContain("NewWindowWidth");
    // The only CDO write is the restore, which saves as EndPlayMap does.
    const restore = WIN.slice(WIN.indexOf("static void Restore()"), WIN.indexOf("static void OnCancelPie()"));
    for (const f of ["NewWindowWidth", "NewWindowHeight", "NewWindowPosition", "LastSize", "MultipleInstancePositions"]) {
      expect(restore).toContain(`Settings->${f} = S.${f};`);
    }
    expect(restore).toContain("Settings->SaveConfig();");
  });

  test("the snapshot is taken from the CDO when a size is applied, and restored on CancelPIE / ShutdownPIE", () => {
    expect(WIN).toContain("Detail::Pending = Detail::Take(*GetDefault<ULevelEditorPlaySettings>());");
    expect(WIN).toContain("FEditorDelegates::CancelPIE.AddStatic(&OnCancelPie)");
    expect(WIN).toContain("FEditorDelegates::ShutdownPIE.AddStatic(&OnShutdownPie)");
    expect(WIN).toContain("FEditorDelegates::CancelPIE.Remove(Detail::CancelPieHandle)");
    expect(WIN).toContain("FEditorDelegates::ShutdownPIE.Remove(Detail::ShutdownPieHandle)");
    // A leftover snapshot is put back before ANY next start (sized or not), only when idle.
    const apply = WIN.slice(WIN.indexOf("ULevelEditorPlaySettings* ApplyToSessionSettings("));
    expect(apply.indexOf("RestoreIfIdle();")).toBeGreaterThan(0);
    expect(apply.indexOf("RestoreIfIdle();")).toBeLessThan(apply.indexOf("if (!Request.IsSet())"));
    expect(WIN).toContain("Detail::Pending.IsSet() && !(GEditor && GEditor->IsPlaySessionInProgress())");
    expect(STATE).toContain("MCPPieWindowSize::Shutdown();");
  });

  test("pie_start parses before the session id, applies on the session copy right before RequestPlaySession", () => {
    const parse = AUTO.indexOf("MCPPieWindowSize::Parse(Params, bInViewport, WindowSizeRequest)");
    const session = AUTO.indexOf("ActiveSessionId = FGuid::NewGuid().ToString();");
    expect(parse).toBeGreaterThan(0);
    expect(session).toBeGreaterThan(parse);
    const net = AUTO.indexOf("SessionParams.EditorPlaySettings = MCPPieNetMode::MakeSessionSettings(NetModeRequest);");
    const apply = AUTO.indexOf(
      "SessionParams.EditorPlaySettings = MCPPieWindowSize::ApplyToSessionSettings(SessionParams.EditorPlaySettings, WindowSizeRequest);",
    );
    const play = AUTO.indexOf("GEditor->RequestPlaySession(SessionParams);");
    expect(apply).toBeGreaterThan(net);
    expect(play).toBeGreaterThan(apply);
    expect(AUTO).toContain("[MapToLoad, bInViewport, NetModeRequest, WindowSizeRequest](float) -> bool");
    expect(AUTO).toContain("MCPPieWindowSize::AppendStartResult(Result, WindowSizeRequest, bInViewport);");
  });

  test("the unattended harness window is sized from the session settings", () => {
    const window = AUTO.indexOf(
      "MCPUnattended::CreateNonActivatingPieWindowForSession(SessionParams.EditorPlaySettings.Get(), SessionClients, WindowNote)",
    );
    expect(window).toBeGreaterThan(
      AUTO.indexOf("SessionParams.EditorPlaySettings = MCPPieWindowSize::ApplyToSessionSettings("),
    );
    expect(UNATTENDED).toContain("return CreateNonActivatingPieWindowForSession(nullptr, NumClients, OutNote);");
    expect(UNATTENDED).toContain(
      "const ULevelEditorPlaySettings* PlaySettings = SessionSettings ? SessionSettings : GetDefault<ULevelEditorPlaySettings>();",
    );
  });

  test("pie_window reports the Slate client area as client_size, plus viewport_size and os_client_size", () => {
    // Pass 30 (build 41): client_size was the Win32 client rect — the WHOLE window, because UE draws
    // its own border and title bar — 646 x 940 for a 640 x 900 request. client_size is now the same
    // quantity as the Play settings / the request (SWindow::GetClientSizeInScreen).
    const describe = UNATTENDED.slice(
      UNATTENDED.indexOf("TSharedRef<FJsonObject> DescribePieWindow()"),
      UNATTENDED.indexOf("FIntPoint GetLastUsablePieViewportSize()"),
    );
    expect(describe).toContain("const FVector2f SlateClient = Window->GetClientSizeInScreen();");
    expect(describe).toMatch(/SetObjectField\(TEXT\("client_size"\), SizeJson\(FIntPoint\(FMath::RoundToInt\(SlateClient\.X\)/);
    expect(describe).toContain(
      'Obj->SetObjectField(TEXT("viewport_size"), SizeJson(GEngine->GameViewport->Viewport->GetSizeXY()));',
    );
    expect(describe).toContain("::GetClientRect(Hwnd, &Client);");
    expect(describe).toContain('Obj->SetObjectField(TEXT("os_client_size"), SizeJson(');
    // The OS rect is never reported as client_size again.
    expect(describe).not.toMatch(/TEXT\("client_size"\), SizeJson\(FIntPoint\(Client\./);
    const def = registry.get("pie_get_state") as ToolDef;
    for (const field of ["client_size", "viewport_size", "os_client_size"]) {
      expect(def.description).toContain(field);
    }
  });

  test("the new files stay under 600 lines", () => {
    for (const f of ["MCPPieWindowSize.cpp", "MCPPieWindowSize.h"]) {
      expect(read("Private", "Commands", f).split("\n").length).toBeLessThanOrEqual(600);
    }
    expect(read("Private", "MCPUnattended.cpp").split("\n").length).toBeLessThanOrEqual(600);
  });
});
