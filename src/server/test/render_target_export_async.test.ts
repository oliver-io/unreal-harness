/**
 * GAP-143 — a script that exports many render targets paid the PNG encoding and the file write
 * on the game thread, and the file stood short under its final name during the call.
 * UMCPPythonLibrary::ExportRenderTargetPngAsync reads on the game thread and encodes + writes on
 * a task; WaitRenderTargetExports is the completion signal.
 *
 * Pinned here (the C++ cannot be compiled or run in this suite):
 *   1. The header reflects both functions to Python.
 *   2. The read and the encoder call are the engine exporter's own (ImageUtils.cpp
 *      ExportRenderTarget2DAsPNG): GetRenderTargetImage on the game thread, CompressImage "PNG"
 *      with the default quality on the task; the ImageWrapper module is loaded on the game thread.
 *   3. Completion: `.part` written, then renamed onto the destination, and only then is the
 *      destination taken off the in-flight list. Used bytes are written, not the allocated size.
 *   4. Every refusal returns an "error: " text before anything is deleted or queued.
 *   5. The queue is bounded and USAGE / BUGS name the functions.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const PLUGIN = join(ROOT, "src", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const HEADER = readFileSync(join(PLUGIN, "Public", "MCPPythonLibrary.h"), "utf8").replace(/\r\n/g, "\n");
const IMPL = readFileSync(join(PLUGIN, "Private", "MCPPythonLibrary_Export.cpp"), "utf8").replace(/\r\n/g, "\n");
const USAGE = readFileSync(join(ROOT, "docs", "USAGE.md"), "utf8");
const BUGS = readFileSync(join(ROOT, "docs", "BUGS.md"), "utf8");

const body = (signature: string): string => {
  const from = IMPL.slice(IMPL.indexOf(signature));
  return from.slice(0, from.indexOf("\n}\n") + 3);
};
const EXPORT = body("FString UMCPPythonLibrary::ExportRenderTargetPngAsync");
const WAIT = body("FString UMCPPythonLibrary::WaitRenderTargetExports");
const WORKER = body("void MCPEncodeAndWrite");

describe("ExportRenderTargetPngAsync / WaitRenderTargetExports (C++ source contract)", () => {
  test("the header reflects both to Python", () => {
    expect(HEADER).toMatch(
      /UFUNCTION\(BlueprintCallable, Category = "MCP\|Python"\)\s*\n\s*static FString ExportRenderTargetPngAsync\(UTextureRenderTarget2D\* RenderTarget, const FString& FilePath, const FString& FileName\);/,
    );
    expect(HEADER).toMatch(
      /UFUNCTION\(BlueprintCallable, Category = "MCP\|Python"\)\s*\n\s*static FString WaitRenderTargetExports\(float TimeLimitSeconds\);/,
    );
  });

  test("the engine exporter's read on the game thread, its encoder call on the task", () => {
    expect(EXPORT.length).toBeGreaterThan(100);
    expect(WORKER.length).toBeGreaterThan(100);
    expect(EXPORT).toContain("FImageUtils::GetRenderTargetImage(RenderTarget, *Image)");
    expect(EXPORT).toContain('FModuleManager::LoadModuleChecked<IImageWrapperModule>(TEXT("ImageWrapper"));');
    expect(EXPORT).not.toContain("CompressImage");
    expect(WORKER).toContain('FImageUtils::CompressImage(CompressedData, TEXT("PNG"), *Image)');
    expect(WORKER).not.toContain("GetRenderTargetImage");
    expect(EXPORT).toContain("UE::Tasks::Launch(");
    // the pixels are read before the task starts: the picture is the target at the call
    expect(EXPORT.indexOf("GetRenderTargetImage(")).toBeLessThan(EXPORT.indexOf("UE::Tasks::Launch("));
  });

  test("a final name is a complete file: .part, rename, then off the in-flight list; used bytes only", () => {
    const save = WORKER.indexOf("FFileHelper::SaveArrayToFile(CompressedData, *PartName)");
    const move = WORKER.indexOf("IFileManager::Get().Move(*FinalName, *PartName");
    const off = WORKER.indexOf("Queue.InFlight.RemoveSingle(FinalName);");
    expect(save).toBeGreaterThan(0);
    expect(move).toBeGreaterThan(save);
    expect(off).toBeGreaterThan(move);
    expect(WORKER).toContain('const FString PartName = FinalName + TEXT(".part");');
    expect(WORKER).not.toContain("GetAllocatedSize");
    expect(WORKER).toContain("Queue.Failures.Add(");
    // an old file of that name is gone when the call returns, before the task is queued
    const del = EXPORT.indexOf("Files.Delete(*FinalName");
    expect(del).toBeGreaterThan(0);
    expect(del).toBeLessThan(EXPORT.indexOf("Queue.InFlight.Add(FinalName);"));
  });

  test("refusals come before anything is deleted or queued", () => {
    const del = EXPORT.indexOf("Files.Delete(*FinalName");
    for (const guard of [
      "if (!IsInGameThread())",
      "if (!RenderTarget)",
      "if (FileName.IsEmpty())",
      "if (!FPaths::ValidatePath(FinalName, &PathError))",
      "if (Format != PF_B8G8R8A8)",
      "if (!RenderTarget->GameThread_GetRenderTargetResource())",
      "if (!FImageUtils::GetRenderTargetImage(RenderTarget, *Image))",
    ]) {
      const at = EXPORT.indexOf(guard);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(del);
      expect(EXPORT.slice(at, at + 400)).toMatch(/return (TEXT\("error: |FString::Printf\(TEXT\("error: )/);
    }
  });

  test("the queue is bounded, one writer a destination, and the wait reports failures once", () => {
    expect(IMPL).toContain("constexpr int32 MCPMaxExportsInFlight = 4;");
    expect(EXPORT).toContain("MCPExportsInFlight(nullptr) >= MCPMaxExportsInFlight || MCPExportsInFlight(&FinalName) > 0");
    expect(WAIT).toContain("FMath::Clamp(static_cast<double>(TimeLimitSeconds), 0.0, 120.0)");
    expect(WAIT).toContain("Failures = MoveTemp(Queue.Failures);");
    expect(WAIT).toContain('FString Text = TEXT("error:");');
    expect(WAIT).toContain("return FString();");
  });

  test("USAGE and BUGS name it", () => {
    expect(USAGE).toContain("export_render_target_png_async");
    expect(USAGE).toContain("wait_render_target_exports");
    expect(BUGS).toContain("GAP-143");
    expect(BUGS).toContain("ExportRenderTargetPngAsync");
  });
});
