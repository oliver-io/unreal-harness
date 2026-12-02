#pragma once

// Internal to editor_gpu_sample (plugin protocol 10) — shared by
//   MCPGpuProfile.cpp          (the command: start / read / cancel, the result, last-frame counters;
//                               its header carries the design notes and the engine facts, file:line)
//   MCPGpuProfile_Sampler.cpp  (the sampler in flight: the per-frame step, the CSV capture, the
//                               measurement context)

#include "CoreMinimal.h"
#include "Async/Future.h"
#include "GPUProfiler.h"
#include "Json.h"

namespace MCPGpuProfile::Internal
{
	constexpr int32 GpuMinFrames = 10;
	constexpr int32 GpuMaxFrames = 2000;
	constexpr int32 GpuDefaultFrames = 120;
	constexpr int32 GpuMaxWarmupFrames = 1000;
	constexpr int32 GpuDefaultWarmupFrames = 60;
	constexpr double GpuMinTimeoutSeconds = 5.0;
	constexpr double GpuMaxTimeoutSeconds = 600.0;
	constexpr double GpuDefaultTimeoutSeconds = 120.0;
	/** Once the frames are in: how long the CSV capture may take to start, end and be written. */
	constexpr double GpuCsvSettleSeconds = 20.0;
	/** Finished samples kept for `read` (this editor session). */
	constexpr int32 GpuMaxKeptSamples = 8;

	enum class EGpuPhase : uint8 { WarmingUp, Sampling, Finishing, Done, Failed, Cancelled };

	struct FGpuSampler
	{
		FString Id;
		FString Label;
		int32 WarmupFrames = GpuDefaultWarmupFrames;
		int32 Frames = GpuDefaultFrames;
		bool bPassBreakdown = true;
		double TimeoutSeconds = GpuDefaultTimeoutSeconds;

		EGpuPhase Phase = EGpuPhase::WarmingUp;
		bool bCancelRequested = false;
		int32 WarmupSeen = 0;
		double StartSeconds = 0.0;
		double SamplingStartSeconds = 0.0;
		double SamplingEndSeconds = 0.0;
		double FinishStartSeconds = 0.0;

		TArray<double> FrameMs;
		TArray<double> GameMs;
		TArray<double> RenderMs;
		TArray<double> RhiMs;
		TArray<double> GpuMs;
		TArray<int32> DrawCalls;
		TArray<int32> Primitives;
		int32 GpuDisjoint = 0;
		FRHIGPUFrameTimeHistory::FState GpuHistory;

		FIntPoint FirstRenderResolution = FIntPoint::ZeroValue;
		FIntPoint LastRenderResolution = FIntPoint::ZeroValue;
		double LastResolutionFraction = 0.0;
		bool bResolutionChanged = false;

		// Pass breakdown: a CSV capture this sampler started (never someone else's).
		FString CsvStatus = TEXT("off");
		FString CsvProblem;
		FString CsvFolder;
		FString CsvFile;
		bool bCsvOurs = false;
		bool bCsvEndRequested = false;
		int32 CsvFirstFrameIndex = -1;
		TSharedFuture<FString> CsvFuture;
		bool bRestoreCsvCvar = false;
		int32 OldCsvCvarValue = 0;

		TSharedPtr<FJsonObject> ContextAtStart;
		TSharedPtr<FJsonObject> ContextAtEnd;
		FString Failure;
		FString FailureHint;
	};

	const TCHAR* GpuPhaseName(EGpuPhase Phase);
	bool GpuPhaseIsTerminal(EGpuPhase Phase);

	/** The sampler running now (null when none). Game thread. */
	TSharedPtr<FGpuSampler>& GpuActiveSampler();
	/** The last GpuMaxKeptSamples finished samplers, oldest first. Game thread. */
	TArray<TSharedPtr<FGpuSampler>>& GpuFinishedSamplers();

	double GpuRound3(double Value);
	TSharedPtr<FJsonObject> GpuSizeJson(const FIntPoint& Size);

	/** What was drawing and how frames were paced — the conditions a measurement was taken under. Game thread. */
	TSharedRef<FJsonObject> GpuDescribeContext();

	/** Warm-up over: drop the GPU frames seen so far, start the CSV capture (when asked), start recording. */
	void GpuBeginSampling(FGpuSampler& S, double Now);

	/** The per-frame step, run from the core ticker. True to run again next frame. */
	bool GpuTick(const TSharedRef<FGpuSampler>& S);
}
