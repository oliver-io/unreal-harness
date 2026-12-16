/**
 * UMCPTraceLibrary — many line traces in one editor call, one bit per line (a wall scanned for
 * openings on a one-centimetre grid is tens of millions of lines; one Python call per line
 * spends its time handing vectors and hit results across, not tracing).
 *
 * Pinned here (the C++ cannot be compiled or run in this suite):
 *   1. The header reflects both functions to Python (BlueprintCallable, not InternalUseOnly).
 *   2. The trace is the engine's first-blocking-hit line trace on the given channel, and the
 *      bit is "hit, and by a mask actor when there is a mask".
 *   3. Line order: TraceGrid's j is the outer count, so line (i, j) is bit j * CountU + i.
 *   4. Every refusal is an "error: " text returned before any trace.
 *   5. The bit text: four lines per hex digit, first line in the highest bit, padded to bytes —
 *      checked against a TypeScript copy of the packing.
 *   6. One way to trace: the lines run on worker threads (ParallelFor), each into its own hit
 *      slot; the hit's actor is read on the game thread afterwards, in line order. No console
 *      variable and no second loop chooses another way.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const PLUGIN = join(ROOT, "src", "Plugin", "UnrealMCP", "Source", "UnrealMCP");
const HEADER = readFileSync(join(PLUGIN, "Public", "MCPTraceLibrary.h"), "utf8").replace(/\r\n/g, "\n");
const IMPL = readFileSync(join(PLUGIN, "Private", "MCPTraceLibrary.cpp"), "utf8").replace(/\r\n/g, "\n");

function body(signature: string): string {
  const from = IMPL.indexOf(signature);
  expect(from).toBeGreaterThan(-1);
  const fn = IMPL.slice(from);
  return fn.slice(0, fn.indexOf("\n}\n") + 3);
}

/** The packing FMCPBitText does, for checking its text form. */
function pack(bits: boolean[]): string {
  const all = bits.slice();
  while (all.length % 8 !== 0) all.push(false);
  let out = "";
  for (let k = 0; k < all.length; k += 4) {
    const n = (all[k] ? 8 : 0) | (all[k + 1] ? 4 : 0) | (all[k + 2] ? 2 : 0) | (all[k + 3] ? 1 : 0);
    out += "0123456789abcdef"[n];
  }
  return out;
}

describe("UMCPTraceLibrary (C++ source contract)", () => {
  test("the header reflects both functions to Python", () => {
    expect(HEADER).toMatch(/UFUNCTION\(BlueprintCallable, Category = "MCP\|Python"\)\s*\n\s*static FString TraceGrid\(UObject\* WorldContextObject, FVector Origin, FVector StepU, int32 CountU, FVector StepV, int32 CountV,/);
    expect(HEADER).toMatch(/UFUNCTION\(BlueprintCallable, Category = "MCP\|Python"\)\s*\n\s*static FString TraceLines\(UObject\* WorldContextObject, const TArray<FVector>& Starts, const TArray<FVector>& Ends,/);
    expect(HEADER).not.toContain("BlueprintInternalUseOnly");
    expect(HEADER).toContain('#include "MCPTraceLibrary.generated.h"');
    expect(HEADER).toContain("class UNREALMCP_API UMCPTraceLibrary : public UBlueprintFunctionLibrary");
  });

  test("the trace is the first blocking hit on the channel; the bit is hit-by-a-mask-actor", () => {
    expect(IMPL).toContain("Blocked[K] = World->LineTraceSingleByChannel(Hits[K], Start, End, Channel, Params) ? 1 : 0;");
    expect(IMPL).toContain("Bits.Add(Blocked[K] != 0 && (Mask.Num() == 0 || Mask.Contains(Hits[K].GetActor())));");
    expect(IMPL).toContain("Params.AddIgnoredActor(Actor);");
    expect(IMPL).toContain("Channel = static_cast<ECollisionChannel>(InChannel);");
  });

  test("TraceGrid: line (i, j) starts at Origin + i StepU + j StepV, ends + Through, j outermost", () => {
    const b = body("FString UMCPTraceLibrary::TraceGrid");
    expect(b).toContain("const int64 Lines = static_cast<int64>(CountU) * static_cast<int64>(CountV);");
    expect(b).toContain("Batch.Run(Lines, [Origin, StepU, StepV, Through, CountU](int64 K, FVector& Start, FVector& End)");
    expect(b).toContain("const FVector Row = Origin + StepV * static_cast<double>(static_cast<int32>(K / CountU));");
    expect(b).toContain("Start = Row + StepU * static_cast<double>(static_cast<int32>(K % CountU));");
    expect(b).toContain("End = Start + Through;");
  });

  test("TraceLines: one line per pair, in order", () => {
    const b = body("FString UMCPTraceLibrary::TraceLines");
    expect(b).toContain("Batch.Run(Starts.Num(), [&Starts, &Ends](int64 K, FVector& Start, FVector& End)");
    expect(b).toContain("Start = Starts[static_cast<int32>(K)];");
    expect(b).toContain("End = Ends[static_cast<int32>(K)];");
  });

  test("every refusal is an error text returned before the first trace", () => {
    for (const sig of ["FString UMCPTraceLibrary::TraceGrid", "FString UMCPTraceLibrary::TraceLines"]) {
      const b = body(sig);
      const firstTrace = b.indexOf("Batch.Run(");
      expect(firstTrace).toBeGreaterThan(-1);
      const refusals = [...b.matchAll(/return (FString::Printf\(TEXT\("error: |TEXT\("error: |Batch\.Error;)/g)];
      expect(refusals.length).toBeGreaterThanOrEqual(3);
      for (const r of refusals) expect(r.index!).toBeLessThan(firstTrace);
    }
    for (const text of ["error: not on the game thread", "error: no world for the context object", "error: channel %d is not a trace channel", "error: MaskActors holds no actor"]) {
      expect(IMPL).toContain(text);
    }
    expect(IMPL).toContain("if (InChannel < 0 || InChannel >= static_cast<int32>(ECC_OverlapAll_Deprecated))");
    expect(IMPL).toContain("if (Lines > MaxLines)");
  });

  test("the bit text: four lines a digit, first line highest, padded to whole bytes", () => {
    expect(IMPL).toContain("Nibble = (Nibble << 1) | (bBit ? 1 : 0);");
    expect(IMPL).toContain("if ((++Count & 3) == 0)");
    expect(IMPL).toContain("while ((Count & 7) != 0)");
    expect(IMPL).toContain('TEXT("0123456789abcdef")');
    expect(pack([true])).toBe("80");
    expect(pack([false, false, false, true, true])).toBe("18");
    expect(pack([true, true, true, true, true, true, true, true, true])).toBe("ff80");
    expect(pack(new Array(8).fill(false))).toBe("00");
  });

  test("one way to trace: worker threads per block, the actor read on the game thread in line order", () => {
    const run = body("void FMCPTraceBatch::Run(int64 Lines, const LineOfType& LineOf, FMCPBitText& Bits) const");
    const workers = run.indexOf('ParallelFor(TEXT("MCPTraceBatch"), Num, MinBatchLines,');
    const read = run.indexOf("for (int32 K = 0; K < Num; ++K)");
    expect(workers).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(workers);
    expect(run).toContain("for (int64 First = 0; First < Lines; First += BlockLines)");
    expect(run).toContain("LineOf(First + K, Start, End);");
    // the worker body ends before the game-thread read: no GetActor inside it
    expect(run.slice(workers, read)).not.toContain("GetActor");
    expect(IMPL.match(/LineTraceSingleByChannel\(H/g)!.length).toBe(1);
    expect(IMPL).not.toContain("TAutoConsoleVariable");
    expect(IMPL).not.toContain("IConsoleManager");
    expect(IMPL).not.toContain("GetValueOnGameThread");
  });
});
