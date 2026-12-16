#include "MCPTraceLibrary.h"

#include "Async/ParallelFor.h"
#include "CollisionQueryParams.h"
#include "Engine/Engine.h"
#include "Engine/EngineTypes.h"
#include "Engine/HitResult.h"
#include "Engine/World.h"
#include "GameFramework/Actor.h"
#include "HAL/IConsoleManager.h"

// Engine references (UE 5.7), read before writing this file:
//   - Runtime/Engine/Classes/Engine/World.h: `bool LineTraceSingleByChannel(FHitResult& OutHit, const FVector& Start,
//     const FVector& End, ECollisionChannel TraceChannel, const FCollisionQueryParams& Params = ..., ...) const`.
//   - Runtime/Engine/Public/CollisionQueryParams.h: `FCollisionQueryParams(FName InTraceTag, bool bInTraceComplex = false,
//     const AActor* InIgnoreActor = NULL)`, `void AddIgnoredActor(const AActor* InIgnoreActor)`.
//   - Runtime/Engine/Classes/Engine/HitResult.h: `AActor* FHitResult::GetActor() const`.
//   - Runtime/Engine/Classes/Engine/Engine.h: `UWorld* GetWorldFromContextObject(const UObject* Object,
//     EGetWorldErrorMode ErrorMode) const`.
//   - Runtime/Engine/Classes/Engine/EngineTypes.h: `enum ECollisionChannel : int`, ECC_OverlapAll_Deprecated (32) after the
//     last usable channel - a trace on it only ever touches (CollisionQueryFilterCallback.cpp), so it is refused.

//
// Engine references for mcp.Trace.Parallel (UE 5.7), read before writing the parallel path:
//   - Runtime/Core/Public/Async/ParallelFor.h:543: `void ParallelFor(const TCHAR* DebugName, int32 Num, int32 MinBatchSize,
//     TFunctionRef<void(int32)> Body, EParallelForFlags Flags = EParallelForFlags::None)` - returns when every index ran.
//   - `UWorld::LineTraceSingleByChannel` is `FPhysicsInterface::RaycastSingle(this, ...)` and nothing else
//     (Runtime/Engine/Private/Collision/WorldCollision.cpp:127-130). The engine's own async traces call that same function
//     from task-graph tasks, several at once (Collision/WorldCollisionAsync.cpp:129-153, :409-416).
//   - Inside it (Collision/SceneQuery.cpp:505-740): the scene's read lock is taken by the query itself (:551) and held
//     until the hit is converted; the stat counters are scoped cycle counters (:511, :955-957); debug drawing is refused
//     off the game thread (World.h:1885, `&& IsInGameThread()`); a hit on a cluster-union component is traced into with
//     `Cast<UClusterUnionComponent>(Hit.GetComponent())` (:606) - the one UObject read the engine itself does there.
//   - The hit's actor: off the game thread the conversion stores a handle TO BE RESOLVED
//     (Collision/CollisionConversions.cpp:223, `FActorInstanceHandle::MakeActorHandleToResolve`), and
//     `FHitResult::GetActor()` = `HitObjectHandle.FetchActor()` (HitResult.h:211-214) "can only be used on the game
//     thread" (ActorInstanceHandle.h:19-30).
//
// What runs where when mcp.Trace.Parallel is 1:
//   on worker threads (ParallelFor, the game thread waits inside it): for each line, its start and end (plain vector
//     arithmetic on values copied before the loop) and ONE call of `World->LineTraceSingleByChannel` into that line's own
//     FHitResult slot, with the batch's one FCollisionQueryParams (built on the game thread before the loop, only read
//     afterwards). Nothing else: no FName is made, no actor or component is looked up, no hit result is read.
//   on the game thread, after each block of lines, in line order: `Hit.GetActor()`, the mask lookup, and the bit text.
// The same lines, the same parameters, the same per-line expression for the answer, the same order in the text.

// 0 (default): the lines of a call are traced one after another on the game thread, as since this library exists.
// 1: as described above. Default 0 until a caller has compared the two on its own data (same call both ways, and the
//    parallel way several times: the texts must all be equal).
static TAutoConsoleVariable<int32> CVarMCPTraceParallel(
	TEXT("mcp.Trace.Parallel"),
	0,
	TEXT("UMCPTraceLibrary: 0 = lines traced one after another on the game thread (default); 1 = the same lines traced on worker threads, actor lookups and the text on the game thread."));

namespace
{
	struct FMCPBitText;

	/** Everything a batch needs, checked once. Error is empty when the batch may run. */
	struct FMCPTraceBatch
	{
		UWorld* World = nullptr;
		ECollisionChannel Channel = ECC_Visibility;
		FCollisionQueryParams Params;
		TSet<const AActor*> Mask;
		FString Error;

		FMCPTraceBatch(UObject* WorldContextObject, int32 InChannel, bool bTraceComplex, const TArray<AActor*>& MaskActors,
			const TArray<AActor*>& IgnoreActors)
			: Params(FName(TEXT("MCPTraceBatch")), bTraceComplex)
		{
			if (!IsInGameThread())
			{
				Error = TEXT("error: not on the game thread");
				return;
			}
			World = GEngine ? GEngine->GetWorldFromContextObject(WorldContextObject, EGetWorldErrorMode::ReturnNull) : nullptr;
			if (!World)
			{
				Error = TEXT("error: no world for the context object");
				return;
			}
			if (InChannel < 0 || InChannel >= static_cast<int32>(ECC_OverlapAll_Deprecated))
			{
				Error = FString::Printf(TEXT("error: channel %d is not a trace channel (0..%d)"), InChannel,
					static_cast<int32>(ECC_OverlapAll_Deprecated) - 1);
				return;
			}
			Channel = static_cast<ECollisionChannel>(InChannel);
			for (const AActor* Actor : IgnoreActors)
			{
				if (Actor)
				{
					Params.AddIgnoredActor(Actor);
				}
			}
			for (const AActor* Actor : MaskActors)
			{
				if (Actor)
				{
					Mask.Add(Actor);
				}
			}
			if (MaskActors.Num() > 0 && Mask.Num() == 0)
			{
				Error = TEXT("error: MaskActors holds no actor");
			}
		}

		/** The line was stopped: a blocking hit, by one of the mask actors when there is a mask. */
		bool Stopped(const FVector& Start, const FVector& End) const
		{
			FHitResult Hit;
			if (!World->LineTraceSingleByChannel(Hit, Start, End, Channel, Params))
			{
				return false;
			}
			return Mask.Num() == 0 || Mask.Contains(Hit.GetActor());
		}

		/** Lines traced on worker threads per block; the block's hit results are then read on the game thread. */
		static constexpr int32 BlockLines = 65536;
		/** Lines per ParallelFor batch: one line is about a microsecond. */
		static constexpr int32 MinBatchLines = 1024;

		/**
		 * The parallel way: lines 0..Lines-1 in blocks. LineOf(K, Start, End) gives line K and must only read values.
		 * Game thread only (it is where the constructor was checked to run). Adds one bit per line to Bits, in line order.
		 */
		template <typename LineOfType>
		void RunParallel(int64 Lines, const LineOfType& LineOf, FMCPBitText& Bits) const;
	};

	/** One bit per line as hex text: four lines per digit, the first in the highest bit, padded to whole bytes. */
	struct FMCPBitText
	{
		FString Text;
		int32 Nibble = 0;
		int64 Count = 0;

		explicit FMCPBitText(int64 Lines)
		{
			Text.Reserve(static_cast<int32>(((Lines + 7) / 8) * 2));
		}

		void Add(bool bBit)
		{
			static const TCHAR Digits[] = TEXT("0123456789abcdef");
			Nibble = (Nibble << 1) | (bBit ? 1 : 0);
			if ((++Count & 3) == 0)
			{
				Text.AppendChar(Digits[Nibble]);
				Nibble = 0;
			}
		}

		FString Finish()
		{
			while ((Count & 7) != 0)
			{
				Add(false);
			}
			return MoveTemp(Text);
		}
	};

	template <typename LineOfType>
	void FMCPTraceBatch::RunParallel(int64 Lines, const LineOfType& LineOf, FMCPBitText& Bits) const
	{
		TArray<FHitResult> Hits;
		TArray<uint8> Blocked;
		Hits.SetNum(static_cast<int32>(FMath::Min<int64>(Lines, BlockLines)));
		Blocked.SetNumZeroed(Hits.Num());
		for (int64 First = 0; First < Lines; First += BlockLines)
		{
			const int32 Num = static_cast<int32>(FMath::Min<int64>(Lines - First, BlockLines));
			ParallelFor(TEXT("MCPTraceBatch"), Num, MinBatchLines, [this, First, &LineOf, &Hits, &Blocked](int32 K)
			{
				FVector Start;
				FVector End;
				LineOf(First + K, Start, End);
				Blocked[K] = World->LineTraceSingleByChannel(Hits[K], Start, End, Channel, Params) ? 1 : 0;
			});
			for (int32 K = 0; K < Num; ++K)
			{
				// the expression of Stopped(), on the hit the worker stored for this line
				Bits.Add(Blocked[K] != 0 && (Mask.Num() == 0 || Mask.Contains(Hits[K].GetActor())));
			}
		}
	}
}

FString UMCPTraceLibrary::TraceGrid(UObject* WorldContextObject, FVector Origin, FVector StepU, int32 CountU, FVector StepV, int32 CountV,
	FVector Through, int32 Channel, bool bTraceComplex, const TArray<AActor*>& MaskActors, const TArray<AActor*>& IgnoreActors)
{
	if (CountU < 1 || CountV < 1)
	{
		return FString::Printf(TEXT("error: counts must be 1 or more (got %d x %d)"), CountU, CountV);
	}
	const int64 Lines = static_cast<int64>(CountU) * static_cast<int64>(CountV);
	if (Lines > MaxLines)
	{
		return FString::Printf(TEXT("error: %lld lines is more than one call makes (%lld)"), Lines, MaxLines);
	}
	const FMCPTraceBatch Batch(WorldContextObject, Channel, bTraceComplex, MaskActors, IgnoreActors);
	if (!Batch.Error.IsEmpty())
	{
		return Batch.Error;
	}
	FMCPBitText Bits(Lines);
	if (CVarMCPTraceParallel.GetValueOnGameThread() != 0)
	{
		// Line K is (I, J) = (K % CountU, K / CountU): the order of the loops below; its start is the same two expressions.
		Batch.RunParallel(Lines, [Origin, StepU, StepV, Through, CountU](int64 K, FVector& Start, FVector& End)
		{
			const FVector Row = Origin + StepV * static_cast<double>(static_cast<int32>(K / CountU));
			Start = Row + StepU * static_cast<double>(static_cast<int32>(K % CountU));
			End = Start + Through;
		}, Bits);
		return Bits.Finish();
	}
	for (int32 J = 0; J < CountV; ++J)
	{
		const FVector Row = Origin + StepV * static_cast<double>(J);
		for (int32 I = 0; I < CountU; ++I)
		{
			const FVector Start = Row + StepU * static_cast<double>(I);
			Bits.Add(Batch.Stopped(Start, Start + Through));
		}
	}
	return Bits.Finish();
}

FString UMCPTraceLibrary::TraceLines(UObject* WorldContextObject, const TArray<FVector>& Starts, const TArray<FVector>& Ends,
	int32 Channel, bool bTraceComplex, const TArray<AActor*>& MaskActors, const TArray<AActor*>& IgnoreActors)
{
	if (Starts.Num() != Ends.Num())
	{
		return FString::Printf(TEXT("error: %d starts but %d ends"), Starts.Num(), Ends.Num());
	}
	if (Starts.Num() < 1)
	{
		return TEXT("error: counts must be 1 or more (got 0 lines)");
	}
	if (static_cast<int64>(Starts.Num()) > MaxLines)
	{
		return FString::Printf(TEXT("error: %d lines is more than one call makes (%lld)"), Starts.Num(), MaxLines);
	}
	const FMCPTraceBatch Batch(WorldContextObject, Channel, bTraceComplex, MaskActors, IgnoreActors);
	if (!Batch.Error.IsEmpty())
	{
		return Batch.Error;
	}
	FMCPBitText Bits(Starts.Num());
	if (CVarMCPTraceParallel.GetValueOnGameThread() != 0)
	{
		Batch.RunParallel(Starts.Num(), [&Starts, &Ends](int64 K, FVector& Start, FVector& End)
		{
			Start = Starts[static_cast<int32>(K)];
			End = Ends[static_cast<int32>(K)];
		}, Bits);
		return Bits.Finish();
	}
	for (int32 K = 0; K < Starts.Num(); ++K)
	{
		Bits.Add(Batch.Stopped(Starts[K], Ends[K]));
	}
	return Bits.Finish();
}
