/**
 * GAP-137 — `unreal.RenderingLibrary.read_render_target` hands Python one colour object per
 * pixel on every call; a script that looks at a subset of the pixels many times (exposure
 * metering) spent most of its time there. UMCPPythonLibrary::ReadRenderTargetSamplesHex makes
 * the same engine read and returns only every Stride-th pixel, as one hex string.
 *
 * Pinned here (the C++ cannot be compiled or run in this suite):
 *   1. The header reflects the function to Python (BlueprintCallable, not InternalUseOnly).
 *   2. The read is the engine helper's own: FRenderTarget::ReadPixels on the game-thread
 *      resource, default flags, the whole target — so sample k is pixel k*Stride of
 *      read_render_target's result.
 *   3. Every refusal is an "error: " text returned before or instead of samples, and the
 *      samples are written red, green, blue, two lower-case hex digits each, in pixel order.
 *   4. USAGE and BUGS name it.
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

const FN = IMPL.slice(IMPL.indexOf("FString UMCPPythonLibrary::ReadRenderTargetSamplesHex"));
const BODY = FN.slice(0, FN.indexOf("\n}\n") + 3);

describe("ReadRenderTargetSamplesHex (C++ source contract)", () => {
  test("the header reflects it to Python", () => {
    expect(HEADER).toMatch(
      /UFUNCTION\(BlueprintCallable, Category = "MCP\|Python"\)\s*\n\s*static FString ReadRenderTargetSamplesHex\(UTextureRenderTarget2D\* RenderTarget, int32 Stride\);/,
    );
    expect(HEADER).toContain("class UTextureRenderTarget2D;");
    expect(HEADER).not.toMatch(/BlueprintInternalUseOnly[^;]*ReadRenderTargetSamplesHex/);
  });

  test("makes the engine helper's read: game-thread resource, default flags, the whole target", () => {
    expect(BODY.length).toBeGreaterThan(100);
    expect(BODY).toContain("FRenderTarget* const Target = RenderTarget->GameThread_GetRenderTargetResource();");
    expect(BODY).toContain("const FIntRect WholeTarget(0, 0, RenderTarget->SizeX, RenderTarget->SizeY);");
    expect(BODY).toContain("Target->ReadPixels(Pixels, FReadSurfaceDataFlags(), WholeTarget)");
    // One read, and only of the 8-bit format the engine helper reads into FColor.
    expect(BODY.match(/ReadPixels\(/g)!.length).toBe(1);
    expect(BODY).toContain("if (Format != PF_B8G8R8A8)");
    expect(BODY).not.toContain("ReadLinearColorPixels");
    for (const include of ['#include "Engine/TextureRenderTarget2D.h"', '#include "TextureResource.h"', '#include "UnrealClient.h"']) {
      expect(IMPL).toContain(include);
    }
  });

  test("refuses with an 'error: ' text before reading, and after a short or failed read", () => {
    const read = BODY.indexOf("Target->ReadPixels(");
    const loop = BODY.indexOf("for (int64 Index = 0;");
    expect(read).toBeGreaterThan(0);
    expect(loop).toBeGreaterThan(read);
    for (const guard of ["if (!RenderTarget)", "if (Stride < 1)", "if (Format != PF_B8G8R8A8)", "if (!Target)"]) {
      const at = BODY.indexOf(guard);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(read);
    }
    const sizeCheck = BODY.indexOf("if (NumPixels != static_cast<int64>(RenderTarget->SizeX) * static_cast<int64>(RenderTarget->SizeY))");
    expect(sizeCheck).toBeGreaterThan(read);
    expect(sizeCheck).toBeLessThan(loop);
    // Every early return is an error text; the only other return is the samples.
    const returns = [...BODY.matchAll(/return ([^;]*);/g)].map((m) => m[1]!);
    expect(returns.length).toBe(7);
    expect(returns.at(-1)).toBe("Hex");
    for (const r of returns.slice(0, -1)) {
      expect(r).toMatch(/TEXT\("error: /);
    }
  });

  test("writes pixels 0, Stride, 2*Stride, ... as lower-case rrggbb", () => {
    expect(BODY).toContain('static const TCHAR HexDigits[] = TEXT("0123456789abcdef");');
    expect(BODY).toContain("for (int64 Index = 0; Index < NumPixels; Index += Stride)");
    const order = ["Pixel.R >> 4", "Pixel.R & 15", "Pixel.G >> 4", "Pixel.G & 15", "Pixel.B >> 4", "Pixel.B & 15"].map((c) =>
      BODY.indexOf(`Hex.AppendChar(HexDigits[${c}]);`),
    );
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(BODY.match(/Hex\.AppendChar\(/g)!.length).toBe(6);
    expect(BODY).not.toContain("Pixel.A");
  });

  test("stays under the 600-line rule", () => {
    expect(IMPL.split("\n").length).toBeLessThanOrEqual(600);
  });
});

describe("ReadRenderTargetSamplesHex (documentation and surface)", () => {
  test("USAGE tells a script how to call it and how to fall back", () => {
    expect(USAGE).toContain("unreal.MCPPythonLibrary.read_render_target_samples_hex(rt, stride)");
    expect(USAGE).toContain('hasattr(unreal.MCPPythonLibrary, "read_render_target_samples_hex")');
    // GAP-138: the example must not keep the function in a name.
    expect(USAGE).not.toContain('read = getattr(unreal.MCPPythonLibrary');
    expect(USAGE).toContain('Do not keep a function of an unreal class in a name');
    expect(USAGE).toContain("bytes.fromhex(txt)");
  });

  test("BUGS records it as GAP-137", () => {
    expect(BUGS).toMatch(/^## GAP-137 — .*read_render_target/m);
  });
});
