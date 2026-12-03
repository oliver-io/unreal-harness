/**
 * GAP-119 — `pie_start` net mode: net_mode (standalone | listen | client), num_clients and
 * single_process override the editor's Play settings for one session. Pinned without an
 * editor:
 *
 *   1. the wire: the three parameters reach the plugin only when given (all omitted =
 *      exactly the old payload); the schema rejects bad values before anything is sent;
 *   2. the protocol gate: below plugin protocol 9 an override is refused with
 *      feature_disabled and nothing is sent (an older binary would silently play the
 *      Play settings' net mode); a plain pie_start is never gated;
 *   3. the C++ source contract (not compiled here — its source is read): the override is a
 *      transient copy of the Play settings CDO handed to RequestPlaySession, never a write
 *      to the CDO; a separate-process override is refused while packages are dirty; the
 *      unattended window follows the session's client count; pie_get_state reports the
 *      running session's net mode and every PIE world.
 *
 * The behaviour itself (a listen server, a dedicated server world) needs a live editor:
 * the LIVE CHECK steps in docs/BUGS.md GAP-119.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { __test } from "../src/pie/lease.ts";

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

async function run(raw: Record<string, unknown>, protocol: number = PLUGIN_PROTOCOL.pieNetMode): Promise<{
  env: any;
  sent: { command: string; params: Record<string, unknown> }[];
}> {
  __test.reset(); // each call is a fresh acquire (a held lease answers already_holding)
  const { conn, sent } = fakeConn(protocol);
  const def = registry.get("pie_start") as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return { env: checked.error, sent };
  const env = await def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
  return { env, sent };
}

describe("pie_start net mode (wire)", () => {
  test("omitted → the old payload exactly (no net-mode keys)", async () => {
    const { env, sent } = await run({});
    expect(env.status).toBe("success");
    expect(sent).toEqual([{ command: "pie_start", params: {} }]);
  });

  test("each parameter is forwarded verbatim, and only when given", async () => {
    let r = await run({ net_mode: "listen" });
    expect(r.sent[0]!.params).toEqual({ net_mode: "listen" });

    r = await run({ net_mode: "client", num_clients: 2, single_process: true });
    expect(r.sent[0]!.params).toEqual({ net_mode: "client", num_clients: 2, single_process: true });

    r = await run({ single_process: false });
    expect(r.sent[0]!.params).toEqual({ single_process: false });

    r = await run({ net_mode: "standalone", map_path: "/Game/M", in_viewport: true });
    expect(r.sent[0]!.params).toEqual({ map_path: "/Game/M", in_viewport: true, net_mode: "standalone" });
  });

  test("bad values are refused before anything is sent", async () => {
    for (const bad of [
      { net_mode: "dedicated" },
      { net_mode: "Listen" },
      { num_clients: 0 },
      { num_clients: 65 },
      { num_clients: 1.5 },
      { single_process: "yes" },
    ]) {
      const { env, sent } = await run(bad);
      expect(sent).toHaveLength(0);
      expect(JSON.stringify(env)).toMatch(/invalid/i);
    }
  });
});

describe("pie_start net mode (protocol gate)", () => {
  test("an override against a protocol-8 plugin is feature_disabled, nothing sent", async () => {
    for (const raw of [{ net_mode: "listen" }, { num_clients: 2 }, { single_process: true }]) {
      const { env, sent } = await run(raw, 8);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("feature_disabled");
      expect(env.error).toContain("protocol 8, needs 9");
      expect(sent).toHaveLength(0);
    }
  });

  test("a plain pie_start is not gated on an old plugin", async () => {
    const { env, sent } = await run({}, 8);
    expect(env.status).toBe("success");
    expect(sent).toEqual([{ command: "pie_start", params: {} }]);
  });

  test("the plugin declares protocol 9 and the gate level matches", () => {
    expect(PLUGIN_PROTOCOL.pieNetMode).toBe(9);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.pieNetMode);
  });

  test("the schema documents the parameters and the description names the gap", () => {
    const def = registry.get("pie_start") as ToolDef;
    const shape = (def.input as any).shape;
    for (const key of ["net_mode", "num_clients", "single_process"]) {
      expect(shape[key].isOptional()).toBe(true);
      expect(shape[key].description).toContain("Play settings");
    }
    expect(def.description).toContain("GAP-120");
    const state = registry.get("pie_get_state") as ToolDef;
    expect(state.description).toContain("worlds[]");
  });
});

describe("pie_start net mode (C++ source contract)", () => {
  const NET = code(read("Private", "Commands", "MCPPieNetMode.cpp"));
  const NET_H = read("Private", "Commands", "MCPPieNetMode.h");
  const AUTO = code(read("Private", "Commands", "MCPAutomationCommands.cpp"));
  const UNATTENDED = code(read("Private", "MCPUnattended.cpp"));
  const UNATTENDED_H = read("Private", "MCPUnattended.h");

  test("the override is a transient copy of the CDO handed to RequestPlaySession — the CDO is never written", () => {
    expect(NET).toContain(
      "FObjectDuplicationParameters DuplicationParams(GetMutableDefault<ULevelEditorPlaySettings>(), GetTransientPackage());",
    );
    expect(NET).toContain("StaticDuplicateObjectEx(DuplicationParams)");
    for (const setter of ["SetPlayNetMode(", "SetPlayNumberOfClients(", "SetRunUnderOneProcess("]) {
      expect(NET).toContain(`Settings->${setter}`);
      // Only the duplicate is mutated.
      expect(NET).not.toMatch(new RegExp(`GetMutableDefault<ULevelEditorPlaySettings>\\(\\)->${setter.replace("(", "\\(")}`));
      expect(AUTO).not.toContain(setter);
    }
    // No override → null → the engine copies the CDO itself, as before.
    expect(NET).toMatch(/if \(!Request\.IsOverride\(\)\)\s*\{\s*return nullptr;/);
    expect(AUTO).toContain("SessionParams.EditorPlaySettings = MCPPieNetMode::MakeSessionSettings(NetModeRequest);");
    const assign = AUTO.indexOf("SessionParams.EditorPlaySettings = ");
    const play = AUTO.indexOf("GEditor->RequestPlaySession(SessionParams);");
    expect(assign).toBeGreaterThan(0);
    expect(play).toBeGreaterThan(assign);
  });

  test("parse → validate → refuse happen in the handler, before the session id or the ticker", () => {
    const parse = AUTO.indexOf("MCPPieNetMode::Parse(Params, NetModeRequest)");
    const save = AUTO.indexOf("MCPPieNetMode::CheckSeparateProcessSave(NetModeRequest, NetModeEffective)");
    const session = AUTO.indexOf("ActiveSessionId = FGuid::NewGuid().ToString();");
    const ticker = AUTO.indexOf("FTSTicker::GetCoreTicker().AddTicker(");
    expect(parse).toBeGreaterThan(0);
    expect(save).toBeGreaterThan(parse);
    expect(session).toBeGreaterThan(save);
    expect(ticker).toBeGreaterThan(session);
    expect(NET).toContain('TEXT("standalone")');
    expect(NET).toContain('TEXT("listen")');
    expect(NET).toContain('TEXT("client")');
    expect(NET).toContain("Value < 1.0 || Value > 64.0");
  });

  test("a separate-process override is refused (asset_dirty) while packages are unsaved", () => {
    // The engine's own predicate (PlayLevel.cpp:1161-1177).
    expect(NET).toContain("return !bSingleProcess && (NumClients > 1 || NetMode == PIE_Client);");
    expect(NET).toMatch(/if \(!Request\.IsOverride\(\) \|\| !Effective\.bLaunchesSeparateProcess/);
    expect(NET).toContain("FEditorFileUtils::GetDirtyPackages(Dirty);");
    expect(NET).toContain("EMCPErrorCode::AssetDirty");
  });

  test("the unattended window follows the session's client count", () => {
    expect(UNATTENDED_H).toContain("CreateNonActivatingPieWindowForClients(int32 NumClients, FString& OutNote);");
    expect(UNATTENDED_H).toContain("PlannedPieWindowForClients(bool bInLevelViewport, int32 NumClients);");
    // GAP-131: the window is now made from the session settings too — the client count still goes in.
    expect(AUTO).toContain(
      "MCPUnattended::CreateNonActivatingPieWindowForSession(SessionParams.EditorPlaySettings.Get(), SessionClients, WindowNote)",
    );
    expect(AUTO).toContain("MCPUnattended::PlannedPieWindowForClients(bInViewport, NetModeEffective.NumClients)");
    // The Play-settings variants delegate (unchanged behaviour for callers without a session count).
    expect(UNATTENDED).toContain("return CreateNonActivatingPieWindowForClients(NumClients, OutNote);");
    expect(UNATTENDED).toContain("return PlannedPieWindowForClients(bInLevelViewport, NumClients);");
  });

  test("pie_get_state reports the running session's net mode, every PIE world and the targeting note", () => {
    expect(AUTO).toContain("MCPPieNetMode::AppendState(Result, bIsRunning);");
    expect(NET).toContain("GEditor->GetPlayInEditorSessionInfo()");
    expect(NET).toContain("Info->OriginalRequestParams.EditorPlaySettings");
    for (const key of ["net_mode", "worlds", "world_targeting", "has_authority", "has_viewport", "local_players"]) {
      expect(NET).toContain(`TEXT("${key}")`);
    }
    expect(NET_H).toContain("namespace MCPPieNetMode");
  });

  test("the new files stay under 600 lines", () => {
    for (const f of ["MCPPieNetMode.cpp", "MCPPieNetMode.h"]) {
      expect(read("Private", "Commands", f).split("\n").length).toBeLessThanOrEqual(600);
    }
  });
});
