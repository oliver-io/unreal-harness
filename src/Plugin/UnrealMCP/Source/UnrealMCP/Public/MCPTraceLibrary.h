#pragma once

#include "CoreMinimal.h"
#include "Kismet/BlueprintFunctionLibrary.h"
#include "MCPTraceLibrary.generated.h"

class AActor;

/**
 * Many line traces in one call, for code run through `editor_python_run`.
 *
 * A Python script can trace one line per call (`unreal.SystemLibrary.line_trace_single`), and
 * every call pays for two vectors going in and a hit result coming back. A scan that asks
 * "does anything stop a line here" for millions of lines (a wall checked for openings on a
 * one-centimetre grid) spends its time on that hand-over, not on the traces. These two
 * functions make the lines in C++ and hand back one BIT per line.
 *
 * Both are reflected (BlueprintCallable), so Python calls them as
 * `unreal.MCPTraceLibrary.trace_grid(...)` / `unreal.MCPTraceLibrary.trace_lines(...)`.
 *
 * The answer, for both: lower-case hex text, four lines per digit, the first line of each
 * four in the digit's highest bit, padded with zero bits to a whole number of bytes — so
 * `numpy.unpackbits(numpy.frombuffer(bytes.fromhex(text), numpy.uint8))[:count]` is one 0/1
 * per line in line order. A bit is 1 when the line was STOPPED: the trace
 * (`UWorld::LineTraceSingleByChannel`, the first blocking hit from start to end) hit
 * something and, when MaskActors is not empty, the actor it hit is one of MaskActors.
 * With MaskActors given, a line whose first blocking hit is any OTHER actor is 0, like a line
 * that hit nothing: put what may stand in front in IgnoreActors.
 *
 * Refused, with a text starting "error: " and no trace made: no world for the context
 * object, a channel number that is not a trace channel (0..31), a count below 1, more than
 * MaxLines lines, or (TraceLines) start and end lists of different lengths. Hex digits
 * never spell "error", so the prefix is unambiguous. Game thread only; the editor does nothing
 * else until the call returns, so size a call to the script time limit.
 *
 * A line that STARTS inside a blocking shape may be reported as stopped at once (the query
 * looks for initial overlaps): start lines in the open. In Python the flag is `trace_complex`
 * (the leading b of a bool name is dropped).
 */
UCLASS()
class UNREALMCP_API UMCPTraceLibrary : public UBlueprintFunctionLibrary
{
	GENERATED_BODY()

public:
	/** The most lines one call makes (TraceGrid: CountU * CountV). */
	static constexpr int64 MaxLines = 64000000;

	/**
	 * CountU * CountV lines on a flat grid: line (i, j) runs from
	 * `Origin + i * StepU + j * StepV` to that point `+ Through`, for i in [0, CountU),
	 * j in [0, CountV). Line order in the answer: j outermost — line index `j * CountU + i`.
	 * Channel is the ECollisionChannel number (ECC_Visibility is 3; the game trace channels
	 * are ECC_GameTraceChannel1 = 14 onwards, in the order of the enum). bTraceComplex as FCollisionQueryParams.
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static FString TraceGrid(UObject* WorldContextObject, FVector Origin, FVector StepU, int32 CountU, FVector StepV, int32 CountV,
		FVector Through, int32 Channel, bool bTraceComplex, const TArray<AActor*>& MaskActors, const TArray<AActor*>& IgnoreActors);

	/** One line per pair `Starts[k] -> Ends[k]`, in that order. Channel, bTraceComplex and the actor lists as TraceGrid. */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static FString TraceLines(UObject* WorldContextObject, const TArray<FVector>& Starts, const TArray<FVector>& Ends,
		int32 Channel, bool bTraceComplex, const TArray<AActor*>& MaskActors, const TArray<AActor*>& IgnoreActors);
};
