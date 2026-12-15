/**
 * GAP-139 — a script that has asked for textures had no way to learn that they arrived and
 * slept a fixed time instead. UMCPPythonLibrary::StreamAllResources hands Python the engine's
 * own wait (IStreamingManager::Get().StreamAllResources) and its answer: how many assets are
 * still in flight.
 *
 * Pinned here (the C++ cannot be compiled or run in this suite):
 *   1. The header reflects the function to Python (BlueprintCallable, not InternalUseOnly).
 *   2. It is the engine call, made once, with a limit that is never 0 (the engine reads 0 as
 *      "the map-load limit") and never long enough to outlast a tool call.
 *   3. The three refusals come before the engine call and answer -1.
 *   4. USAGE and BUGS name it, and USAGE's example keeps no function of an unreal class in a
 *      name (GAP-138).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const PLUGIN = join(ROOT, "src", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const HEADER = readFileSync(join(PLUGIN, "Public", "MCPPythonLibrary.h"), "utf8").replace(/\r\n/g, "\n");
const IMPL = readFileSync(join(PLUGIN, "Private", "MCPPythonLibrary.cpp"), "utf8").replace(/\r\n/g, "\n");
const USAGE = readFileSync(join(ROOT, "docs", "USAGE.md"), "utf8");
const BUGS = readFileSync(join(ROOT, "docs", "BUGS.md"), "utf8");

const FN = IMPL.slice(IMPL.indexOf("int32 UMCPPythonLibrary::StreamAllResources"));
const BODY = FN.slice(0, FN.indexOf("\n}\n") + 3);

describe("StreamAllResources (C++ source contract)", () => {
  test("the header reflects it to Python", () => {
    expect(HEADER).toMatch(
      /UFUNCTION\(BlueprintCallable, Category = "MCP\|Python"\)\s*\n\s*static int32 StreamAllResources\(float TimeLimitSeconds\);/,
    );
    expect(HEADER).not.toMatch(/BlueprintInternalUseOnly[^;]*StreamAllResources/);
  });

  test("is the engine's wait, called once", () => {
    expect(BODY.length).toBeGreaterThan(100);
    expect(BODY).toContain("return IStreamingManager::Get().StreamAllResources(TimeLimit);");
    expect(BODY.match(/StreamAllResources\(/g)!.length).toBe(2); // the definition line and the one engine call
    expect(IMPL).toContain('#include "ContentStreaming.h"');
    expect(IMPL).toContain('#include "RenderAssetUpdate.h"');
  });

  test("the limit is never 0 and never long", () => {
    expect(BODY).toContain("const float TimeLimit = FMath::Clamp(TimeLimitSeconds, 0.01f, 30.0f);");
    expect(BODY).not.toContain("StreamAllResources(TimeLimitSeconds)");
    expect(BODY).not.toContain("StreamAllResources()");
  });

  test("refuses with -1 before the engine call: no engine, not the game thread, streaming suspended", () => {
    const guard = BODY.indexOf("if (!GEngine || !IsInGameThread() || IsAssetStreamingSuspended())");
    const call = BODY.indexOf("IStreamingManager::Get()");
    expect(guard).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(guard);
    expect(BODY.slice(guard, call)).toContain("return -1;");
  });

  test("USAGE and BUGS name it; the example keeps no unreal function in a name", () => {
    expect(USAGE).toContain("unreal.MCPPythonLibrary.stream_all_resources(seconds)");
    expect(USAGE).toContain('has = hasattr(unreal.MCPPythonLibrary, "stream_all_resources")');
    expect(USAGE).not.toMatch(/=\s*getattr\(unreal\.MCPPythonLibrary,\s*"stream_all_resources"/);
    expect(USAGE).not.toMatch(/=\s*unreal\.MCPPythonLibrary\.stream_all_resources\s*$/m);
    expect(BUGS).toContain("## GAP-139");
    expect(BUGS).toContain("UMCPPythonLibrary::StreamAllResources");
  });
});
