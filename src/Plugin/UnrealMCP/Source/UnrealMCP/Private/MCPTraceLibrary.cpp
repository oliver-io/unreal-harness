#include "MCPTraceLibrary.h"

#include "CollisionQueryParams.h"
#include "Engine/Engine.h"
#include "Engine/EngineTypes.h"
#include "Engine/HitResult.h"
#include "Engine/World.h"
#include "GameFramework/Actor.h"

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

namespace
{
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
	for (int32 K = 0; K < Starts.Num(); ++K)
	{
		Bits.Add(Batch.Stopped(Starts[K], Ends[K]));
	}
	return Bits.Finish();
}
