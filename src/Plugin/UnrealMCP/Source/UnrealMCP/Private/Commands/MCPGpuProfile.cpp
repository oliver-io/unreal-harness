// editor_gpu_sample — per-frame GPU and thread timings over N engine frames (plugin protocol 10).
//
// FILES (split per the 600-line rule)
//   MCPGpuProfile.cpp          this file: the command (start / read / cancel), the result, and the
//                              last-frame counters editor_perf_snapshot reports.
//   MCPGpuProfile_Sampler.cpp  the sampler in flight: the per-frame step, the CSV capture, the context.
//   MCPGpuProfile_Internal.h   the sampler state and the declarations the two share.
//
// DESIGN
//   start: validates, creates THE sampler (one at a time), registers it on the core ticker and
//   returns at once — a command runs on the game thread, and frames only advance between
//   commands, so a multi-frame measurement cannot block inside one. The ticker callback runs once
//   per engine frame after that frame's world tick and viewport draw (the same placement
//   pie_capture_from_pose's deferred grab relies on, see MCPAutomationCommands_PoseCapture.cpp).
//   It skips `warmup_frames`, then records `frames` engine frames, then settles the optional CSV
//   capture. read: the state and, once finished, the raw per-frame series. cancel: stop early.
//   The MCP server polls read and computes every statistic (src/server/src/gpu/); nothing here
//   averages anything.
//
// ENGINE SOURCES (UE 5.7, Engine/Source/Runtime/…)
//   frame_ms     FApp::GetCurrentTime() - FApp::GetLastTime(): what `stat unit` shows as Frame
//                (Engine/Private/UnrealClient.cpp:365-369).
//   game/render/ GGameThreadTime / GRenderThreadTime / GRHIThreadTime (cycles, set once per frame;
//   rhi_ms       RenderCore/Public/RenderTimer.h:108-117; the game-thread figure is computed in
//                FViewport::Draw, Engine/Private/UnrealClient.cpp:1760-1779) — the `stat unit`
//                Game / Draw / RHIT rows (UnrealClient.cpp:374-387). FStatUnitData
//                (Engine/Public/UnrealClient.h:283) is only filled on a viewport showing stat unit,
//                so the globals are read directly.
//   gpu_ms       FRHIGPUFrameTimeHistory (RHI/Public/GPUProfiler.h:938-977): the RHI GPU profiler
//                pushes every GPU frame's busy time (RHI/Private/GPUProfiler.cpp:2578, :2591); a
//                consumer-owned FState pops each one exactly once (GPUProfiler.cpp:2674-2704). Polling
//                RHIGetGPUFrameCycles (RHI/Public/DynamicRHI.h:1301) once per engine frame would
//                repeat or skip GPU frames; the history does not. Empty under -nullrhi.
//   draw_calls / GNumDrawCallsRHI[0] / GNumPrimitivesDrawnRHI[0] (RHI/Public/RHIStats.h:70-71), set
//   primitives   once per frame by FRHIDrawStats::ProcessAsFrameStats (RHI/Private/RHI.cpp:1264-1308)
//                — the `stat unit` Draws / Prims rows (UnrealClient.cpp:899-918).
//   resolution   GPixelRenderCounters (RenderCore/Public/RenderCounters.h:8-49) — the `stat unit`
//                RenderRes row (UnrealClient.cpp:889-895): the LAST view rendered.
//   GPU passes   5.7 runs the RHI GPU profiler (RHI_NEW_GPU_PROFILER defaults to 1,
//                RHI/Public/RHIDefinitions.h:68-70); FRealtimeGPUProfiler is a stub under it
//                (RenderCore/Private/ProfilingDebugging/RealtimeGPUProfiler.cpp:12-14). Its stat
//                sink emits every GPU stat (DECLARE_GPU_STAT scopes: BasePass, ShadowDepths,
//                Translucency, …) per frame to the stats system and, while r.GPUCsvStatsEnabled
//                is 1 and a CSV capture runs, to the CSV profiler's "GPU" category as EXCLUSIVE
//                busy+wait ms of graphics queue 0 (GPUProfiler.cpp:111-114, 1660-1693, 2528-2564);
//                the whole-queue remainder is the stat "Unaccounted" (GPUProfiler.cpp:1426-1427).
//                So the pass breakdown is a CSV capture (FCsvProfiler::BeginCapture / EndCapture,
//                Core/Public/ProfilingDebugging/CsvProfiler.h:446-456; EndCapture's future resolves
//                to the written file, Core/Private/ProfilingDebugging/CsvProfiler.cpp:3903, 4026-4096)
//                of the sampled window, under Saved/Profiling/MCPGpuSample/<id>/, parsed by the
//                server. The cvar is restored afterwards; an existing capture is never touched.
//   settling     GShaderCompilingManager->GetNumRemainingJobs (Engine/Public/ShaderCompiler.h:1156,
//                :1307), PipelineStateCache::NumActivePrecacheRequests (RHI/Public/
//                PipelineStateCache.h:224) — reported so a caller can see compiles still running.

#include "MCPGpuProfile.h"
#include "MCPGpuProfile_Internal.h"
#include "Commands/MCPCommonUtils.h"

#include "Containers/Ticker.h"
#include "DynamicRHI.h"
#include "HAL/PlatformTime.h"
#include "Misc/App.h"
#include "Misc/Guid.h"
#include "PipelineStateCache.h"
#include "RHI.h"
#include "RHIStats.h"
#include "RenderCounters.h"
#include "RenderTimer.h"
#include "ShaderCompiler.h"

namespace MCPGpuProfile::Internal
{
	static TArray<TSharedPtr<FJsonValue>> GpuNumbers(const TArray<double>& Values)
	{
		TArray<TSharedPtr<FJsonValue>> Out;
		Out.Reserve(Values.Num());
		for (const double Value : Values)
		{
			Out.Add(MakeShared<FJsonValueNumber>(GpuRound3(Value)));
		}
		return Out;
	}

	static TArray<TSharedPtr<FJsonValue>> GpuCounts(const TArray<int32>& Values)
	{
		TArray<TSharedPtr<FJsonValue>> Out;
		Out.Reserve(Values.Num());
		for (const int32 Value : Values)
		{
			Out.Add(MakeShared<FJsonValueNumber>(static_cast<double>(Value)));
		}
		return Out;
	}

	static TSharedPtr<FGpuSampler> GpuFind(const FString& Id)
	{
		const TSharedPtr<FGpuSampler>& Active = GpuActiveSampler();
		if (Active.IsValid() && Active->Id == Id)
		{
			return Active;
		}
		for (const TSharedPtr<FGpuSampler>& Done : GpuFinishedSamplers())
		{
			if (Done.IsValid() && Done->Id == Id)
			{
				return Done;
			}
		}
		return nullptr;
	}

	static TSharedPtr<FJsonObject> GpuDescribe(const FGpuSampler& S)
	{
		TSharedPtr<FJsonObject> Out = MakeShared<FJsonObject>();
		Out->SetStringField(TEXT("sample_id"), S.Id);
		Out->SetStringField(TEXT("label"), S.Label);
		Out->SetStringField(TEXT("state"), GpuPhaseName(S.Phase));
		Out->SetBoolField(TEXT("finished"), GpuPhaseIsTerminal(S.Phase));
		Out->SetNumberField(TEXT("frames_requested"), S.Frames);
		Out->SetNumberField(TEXT("warmup_frames"), S.WarmupFrames);
		Out->SetNumberField(TEXT("warmup_seen"), S.WarmupSeen);
		Out->SetNumberField(TEXT("frames_collected"), S.FrameMs.Num());
		Out->SetBoolField(TEXT("pass_breakdown_requested"), S.bPassBreakdown);
		Out->SetNumberField(TEXT("timeout_seconds"), S.TimeoutSeconds);
		Out->SetNumberField(TEXT("elapsed_ms"), GpuRound3((FPlatformTime::Seconds() - S.StartSeconds) * 1000.0));
		if (S.SamplingStartSeconds > 0.0)
		{
			const double End = S.SamplingEndSeconds > 0.0 ? S.SamplingEndSeconds : FPlatformTime::Seconds();
			Out->SetNumberField(TEXT("sampling_wall_ms"), GpuRound3((End - S.SamplingStartSeconds) * 1000.0));
		}

		TSharedPtr<FJsonObject> Csv = MakeShared<FJsonObject>();
		Csv->SetStringField(TEXT("status"), S.CsvStatus);
		Csv->SetStringField(TEXT("file"), S.CsvFile);
		Csv->SetStringField(TEXT("folder"), S.CsvFolder);
		Csv->SetStringField(TEXT("problem"), S.CsvProblem);
		Csv->SetNumberField(TEXT("first_sampled_frame_captured"), S.CsvFirstFrameIndex);
		Out->SetObjectField(TEXT("csv"), Csv);

		if (S.ContextAtStart.IsValid())
		{
			Out->SetObjectField(TEXT("context_start"), S.ContextAtStart);
		}
		if (!S.Failure.IsEmpty())
		{
			Out->SetStringField(TEXT("failure"), S.Failure);
			Out->SetStringField(TEXT("failure_hint"), S.FailureHint);
		}
		if (!GpuPhaseIsTerminal(S.Phase))
		{
			return Out;
		}

		// Finished (done, failed or cancelled): the raw series, whatever was collected.
		if (S.ContextAtEnd.IsValid())
		{
			Out->SetObjectField(TEXT("context_end"), S.ContextAtEnd);
		}
		TSharedPtr<FJsonObject> Series = MakeShared<FJsonObject>();
		Series->SetArrayField(TEXT("frame_ms"), GpuNumbers(S.FrameMs));
		Series->SetArrayField(TEXT("game_thread_ms"), GpuNumbers(S.GameMs));
		Series->SetArrayField(TEXT("render_thread_ms"), GpuNumbers(S.RenderMs));
		Series->SetArrayField(TEXT("rhi_thread_ms"), GpuNumbers(S.RhiMs));
		Series->SetArrayField(TEXT("gpu_ms"), GpuNumbers(S.GpuMs));
		Series->SetArrayField(TEXT("draw_calls"), GpuCounts(S.DrawCalls));
		Series->SetArrayField(TEXT("primitives"), GpuCounts(S.Primitives));
		Out->SetObjectField(TEXT("series"), Series);
		Out->SetNumberField(TEXT("gpu_frames"), S.GpuMs.Num());
		Out->SetNumberField(TEXT("gpu_disjoint"), S.GpuDisjoint);
		Out->SetObjectField(TEXT("render_resolution"), GpuSizeJson(S.LastRenderResolution));
		Out->SetObjectField(TEXT("render_resolution_first"), GpuSizeJson(S.FirstRenderResolution));
		Out->SetBoolField(TEXT("render_resolution_changed"), S.bResolutionChanged);
		Out->SetNumberField(TEXT("resolution_fraction"), S.LastResolutionFraction);
		return Out;
	}

	static TSharedPtr<FJsonObject> GpuStart(const TSharedPtr<FJsonObject>& Params)
	{
		const TSharedPtr<FGpuSampler>& Running = GpuActiveSampler();
		if (Running.IsValid() && !GpuPhaseIsTerminal(Running->Phase))
		{
			TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("editor_gpu_sample: sample '%s' is still %s; one sample runs at a time. Nothing was started."),
					*Running->Id, GpuPhaseName(Running->Phase)),
				EMCPErrorCode::EngineBusy,
				TEXT("Wait for it (editor_gpu_sample is normally called through the MCP server, which waits), or stop it with action 'cancel' and its sample_id."));
			Err->SetStringField(TEXT("active_sample_id"), Running->Id);
			return Err;
		}

		double FramesValue = static_cast<double>(GpuDefaultFrames);
		double WarmupValue = static_cast<double>(GpuDefaultWarmupFrames);
		double TimeoutValue = GpuDefaultTimeoutSeconds;
		bool bPassBreakdown = true;
		FString Label;
		Params->TryGetNumberField(TEXT("frames"), FramesValue);
		Params->TryGetNumberField(TEXT("warmup_frames"), WarmupValue);
		Params->TryGetNumberField(TEXT("timeout_seconds"), TimeoutValue);
		Params->TryGetBoolField(TEXT("pass_breakdown"), bPassBreakdown);
		Params->TryGetStringField(TEXT("label"), Label);

		const int32 Frames = FMath::RoundToInt32(FramesValue);
		const int32 Warmup = FMath::RoundToInt32(WarmupValue);
		if (Frames < GpuMinFrames || Frames > GpuMaxFrames || Warmup < 0 || Warmup > GpuMaxWarmupFrames ||
			TimeoutValue < GpuMinTimeoutSeconds || TimeoutValue > GpuMaxTimeoutSeconds || Label.Len() > 128)
		{
			return FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("editor_gpu_sample: out of range — frames %d (%d-%d), warmup_frames %d (0-%d), timeout_seconds %.1f (%.0f-%.0f), label length %d (at most 128). Nothing was started."),
					Frames, GpuMinFrames, GpuMaxFrames, Warmup, GpuMaxWarmupFrames, TimeoutValue, GpuMinTimeoutSeconds, GpuMaxTimeoutSeconds, Label.Len()),
				EMCPErrorCode::InvalidArgument,
				TEXT("Pass values inside the ranges named in the message."));
		}

		TSharedRef<FGpuSampler> S = MakeShared<FGpuSampler>();
		S->Id = FString::Printf(TEXT("gpu_%s"), *FGuid::NewGuid().ToString(EGuidFormats::Digits).Left(12).ToLower());
		S->Label = Label;
		S->Frames = Frames;
		S->WarmupFrames = Warmup;
		S->TimeoutSeconds = TimeoutValue;
		S->bPassBreakdown = bPassBreakdown;
		S->StartSeconds = FPlatformTime::Seconds();
		S->ContextAtStart = GpuDescribeContext();
		if (Warmup == 0)
		{
			GpuBeginSampling(*S, S->StartSeconds);
		}
		GpuActiveSampler() = S;

		FTSTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateLambda(
			[S](float) -> bool
			{
				return GpuTick(S);
			}), 0.0f);

		return GpuDescribe(*S);
	}

	static TSharedPtr<FJsonObject> GpuUnknownId(const FString& Id)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("editor_gpu_sample: no sample '%s' in this editor session."), *Id),
			EMCPErrorCode::InvalidArgument,
			FString::Printf(TEXT("sample_id comes from action 'start'; the last %d finished samples are kept until the editor restarts."), GpuMaxKeptSamples));
	}
}

namespace MCPGpuProfile
{
TSharedPtr<FJsonObject> HandleGpuSample(const TSharedPtr<FJsonObject>& InParams)
{
	TSharedPtr<FJsonObject> Params = InParams;
	if (!Params.IsValid())
	{
		Params = MakeShared<FJsonObject>();
	}
	FString Action;
	if (!Params->TryGetStringField(TEXT("action"), Action) || Action.IsEmpty())
	{
		Action = TEXT("start");
	}
	if (Action == TEXT("start"))
	{
		return Internal::GpuStart(Params);
	}

	FString Id;
	Params->TryGetStringField(TEXT("sample_id"), Id);
	if (Action != TEXT("read") && Action != TEXT("cancel"))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("editor_gpu_sample: unknown action '%s'."), *Action),
			EMCPErrorCode::InvalidArgument,
			TEXT("Valid actions are: start, read, cancel."));
	}
	const TSharedPtr<Internal::FGpuSampler> S = Internal::GpuFind(Id);
	if (!S.IsValid())
	{
		return Internal::GpuUnknownId(Id);
	}
	if (Action == TEXT("cancel") && !Internal::GpuPhaseIsTerminal(S->Phase))
	{
		// The ticker settles it on its next run: a CSV capture it started is ended there.
		S->bCancelRequested = true;
	}
	return Internal::GpuDescribe(*S);
}

TSharedRef<FJsonObject> DescribeLastFrame()
{
	TSharedRef<FJsonObject> Out = MakeShared<FJsonObject>();
	Out->SetNumberField(TEXT("frame_ms"), Internal::GpuRound3((FApp::GetCurrentTime() - FApp::GetLastTime()) * 1000.0));
	Out->SetNumberField(TEXT("game_thread_ms"), Internal::GpuRound3(static_cast<double>(FPlatformTime::ToMilliseconds(GGameThreadTime))));
	Out->SetNumberField(TEXT("render_thread_ms"), Internal::GpuRound3(static_cast<double>(FPlatformTime::ToMilliseconds(GRenderThreadTime))));
	Out->SetNumberField(TEXT("rhi_thread_ms"), Internal::GpuRound3(static_cast<double>(FPlatformTime::ToMilliseconds(GRHIThreadTime))));
	Out->SetNumberField(TEXT("gpu_ms"), Internal::GpuRound3(static_cast<double>(FPlatformTime::ToMilliseconds(RHIGetGPUFrameCycles(0)))));
	Out->SetNumberField(TEXT("draw_calls"), GNumDrawCallsRHI[0]);
	Out->SetNumberField(TEXT("primitives"), GNumPrimitivesDrawnRHI[0]);
	Out->SetObjectField(TEXT("render_resolution"), Internal::GpuSizeJson(GPixelRenderCounters.GetRenderResolution()));
	Out->SetNumberField(TEXT("resolution_fraction"), static_cast<double>(GPixelRenderCounters.GetResolutionFraction()));
	Out->SetBoolField(TEXT("gpu_timestamps_supported"), GSupportsTimestampRenderQueries);
	Out->SetNumberField(TEXT("shader_jobs_remaining"), GShaderCompilingManager ? GShaderCompilingManager->GetNumRemainingJobs() : 0);
	Out->SetNumberField(TEXT("pso_precache_requests"), static_cast<double>(PipelineStateCache::NumActivePrecacheRequests()));
	Out->SetStringField(TEXT("note"), TEXT("One frame's counters (the `stat unit` sources), not a distribution. For mean/median/p95 over many frames and a GPU pass breakdown use editor_gpu_sample."));
	return Out;
}
}
