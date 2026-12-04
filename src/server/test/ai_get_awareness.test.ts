/**
 * ai_get_awareness `component_class` (plugin protocol 14). Pinned without an editor:
 *
 *   1. the wire: without component_class the payload is `{ actor_name }` exactly as before;
 *      with it, the trimmed class rides along;
 *   2. the protocol gate: below plugin protocol 14 component_class is refused with
 *      feature_disabled and nothing is sent (an older binary would silently ignore it and
 *      read the "CombatAwareness" name match instead);
 *   3. schema: an empty / blank component_class is refused before anything is sent;
 *   4. the C++ source contract (read, not compiled): the plugin declares protocol >= 14, the
 *      handler resolves the class with FMCPCommonUtils::ResolveClass, refuses a non-component
 *      class, matches with IsA, and keeps the substring match as the default.
 *
 * Which component a live pawn reports needs PIE: the live check in docs/BUGS.md.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UnrealConnection } from "../src/bridge/connection.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";

const registry = buildRegistry();

type Wire = { type: string; params: Record<string, unknown> };

/** A fake plugin on a loopback port: answers mcp_status with `protocol`, records the rest. */
function startBridge(protocol: number) {
  const received: Wire[] = [];
  let statusProbes = 0;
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
            statusProbes++;
            socket.write(JSON.stringify({ status: "success", result: { ready: true, protocol } }) + "\n");
            continue;
          }
          received.push(msg);
          socket.write(JSON.stringify({ status: "success", result: { has_awareness: false } }) + "\n");
        }
      },
    },
  });
  return { port: server.port, received, probes: () => statusProbes, stop: () => server.stop(true) };
}

let bridge: ReturnType<typeof startBridge> | undefined;
afterEach(() => {
  bridge?.stop();
  bridge = undefined;
});

async function runTool(raw: Record<string, unknown>, conn: UnrealConnection): Promise<any> {
  const def = registry.get("ai_get_awareness") as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

describe("ai_get_awareness component_class: wire and protocol gate", () => {
  test("registry: read-only ai tool, wire command unchanged, component_class optional", () => {
    const def = registry.get("ai_get_awareness")!;
    expect(def.domain).toBe("ai");
    expect(def.command).toBe("ai_get_awareness");
    expect(def.annotations?.readOnlyHint).toBe(true);
    expect("component_class" in def.input.shape).toBe(true);
    expect(def.description).toContain("component_class");
    expect(def.description).toContain("CombatAwareness");
  });

  test("without component_class: payload is { actor_name } only (old binaries unaffected)", async () => {
    bridge = startBridge(13);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const env = await runTool({ actor_name: "AI_Guard" }, conn);
    expect(env.status).toBe("success");
    expect(bridge.received.length).toBe(1);
    expect(bridge.received[0]!.type).toBe("ai_get_awareness");
    expect(bridge.received[0]!.params).toEqual({ actor_name: "AI_Guard" });
  });

  test("component_class on a protocol-14 plugin is forwarded, trimmed", async () => {
    bridge = startBridge(14);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const env = await runTool({ actor_name: "AI_Guard", component_class: " /Script/MyGame.MyAwarenessComponent " }, conn);
    expect(env.status).toBe("success");
    expect(bridge.received.length).toBe(1);
    expect(bridge.received[0]!.type).toBe("ai_get_awareness");
    expect(bridge.received[0]!.params).toEqual({
      actor_name: "AI_Guard",
      component_class: "/Script/MyGame.MyAwarenessComponent",
    });
  });

  test("component_class below protocol 14 is refused with feature_disabled and nothing is sent", async () => {
    bridge = startBridge(13);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    const env = await runTool({ actor_name: "AI_Guard", component_class: "MyAwarenessComponent" }, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("feature_disabled");
    expect(env.error).toContain("needs 14");
    expect(env.error).toContain("ai_get_awareness component_class");
    expect(bridge.received.length).toBe(0);
  });

  test("blank component_class is a schema refusal, nothing sent", async () => {
    bridge = startBridge(14);
    const conn = new UnrealConnection("127.0.0.1", bridge.port);
    for (const component_class of ["", "   "]) {
      const env = await runTool({ actor_name: "AI_Guard", component_class }, conn);
      expect(env.status).toBe("error");
      expect(env.error_code).toBe("invalid_params");
    }
    expect(bridge.received.length).toBe(0);
    expect(bridge.probes()).toBe(0);
  });
});

const PLUGIN = join(import.meta.dir, "..", "..", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

describe("ai_get_awareness component_class: C++ source contract", () => {
  const SRC = code(read("Private", "Commands", "MCPAIRuntimeCommands.cpp"));
  const handler = SRC.slice(
    SRC.indexOf("FMCPAIRuntimeCommands::HandleGetAIAwareness"),
    SRC.indexOf("FMCPAIRuntimeCommands::HandleGetAIPerception"),
  );

  test("the plugin declares protocol >= 14 and the gate level is 14", () => {
    expect(PLUGIN_PROTOCOL.awarenessComponentClass).toBe(14);
    const level = Number(read("Public", "MCPEditorState.h").match(/constexpr int32 PluginProtocol = (\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(PLUGIN_PROTOCOL.awarenessComponentClass);
  });

  test("handler: ResolveClass, ActorComponent check, IsA when given, substring default kept", () => {
    expect(handler.length).toBeGreaterThan(0);
    expect(handler).toContain('Params->TryGetStringField(TEXT("component_class"), ComponentClassName)');
    expect(handler).toContain("FMCPCommonUtils::ResolveClass(ComponentClassName)");
    expect(handler).toContain("EMCPErrorCode::ClassNotLoaded");
    expect(handler).toContain("ComponentClass->IsChildOf(UActorComponent::StaticClass())");
    expect(handler).toContain("EMCPErrorCode::UnsupportedClass");
    expect(handler).toMatch(/ComponentClass\s*\?\s*Comp->IsA\(ComponentClass\)\s*:\s*Comp->GetClass\(\)->GetName\(\)\.Contains\(TEXT\("CombatAwareness"\)\)/);
    expect(read("Private", "Commands", "MCPAIRuntimeCommands.cpp").split("\n").length).toBeLessThanOrEqual(600);
  });
});
