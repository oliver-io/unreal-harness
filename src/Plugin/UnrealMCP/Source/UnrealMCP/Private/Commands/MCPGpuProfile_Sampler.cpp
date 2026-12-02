// editor_gpu_sample — the sampler in flight: the per-frame step run from the core ticker, the
// CSV capture behind the GPU pass breakdown, and the measurement context. Satellite of
// MCPGpuProfile.cpp, whose header carries the design notes and the engine facts (file:line,
// UE 5.7) this relies on; shared declarations in MCPGpuProfile_Internal.h.

#include "MCPGpuProfile_Internal.h"
#include "MCPUnattended.h"

#include "DynamicRHI.h"
#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "HAL/FileManager.h"
#include "HAL/IConsoleManager.h"
#include "HAL/PlatformTime.h"
#include "LevelEditorViewport.h"
#include "Misc/App.h"
#include "Misc/Paths.h"
#include "PipelineStateCache.h"
#include "ProfilingDebugging/CsvProfiler.h"
#include "RHI.h"
#include "RHIStats.h"
#include "RenderCounters.h"
#include "RenderTimer.h"
#include "ShaderCompiler.h"
#include "UnrealClient.h"

namespace MCPGpuProfile::Internal
{
	const TCHAR* GpuPhaseName(EGpuPhase Phase)
	{
		switch (Phase)
		{
		case EGpuPhase::WarmingUp: return TEXT("warming_up");
		case EGpuPhase::Sampling:  return TEXT("sampling");
		case EGpuPhase::Finishing: return TEXT("finishing");
		case EGpuPhase::Done:      return TEXT("done");
		case EGpuPhase::Failed:    return TEXT("failed");
		case EGpuPhase::Cancelled: return TEXT("cancelled");
		default:                   return TEXT("unknown");
		}
	}

	bool GpuPhaseIsTerminal(EGpuPhase Phase)
	{
		return Phase == EGpuPhase::Done || Phase == EGpuPhase::Failed || Phase == EGpuPhase::Cancelled;
	}

	TSharedPtr<FGpuSampler>& GpuActiveSampler()
	{
		static TSharedPtr<FGpuSampler> Active;
		return Active;
	}

	TArray<TSharedPtr<FGpuSampler>>& GpuFinishedSamplers()
	{
		static TArray<TSharedPtr<FGpuSampler>> Finished;
		return Finished;
	}

	double GpuRound3(double Value)
	{
		return FMath::RoundToDouble(Value * 1000.0) / 1000.0;
	}

	TSharedPtr<FJsonObject> GpuSizeJson(const FIntPoint& Size)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetNumberField(TEXT("x"), Size.X);
		Obj->SetNumberField(TEXT("y"), Size.Y);
		return Obj;
	}

	static int32 GpuCvarInt(const TCHAR* Name, int32 Fallback)
	{
		const IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(Name);
		return Var ? Var->GetInt() : Fallback;
	}

	static double GpuCvarFloat(const TCHAR* Name, double Fallback)
	{
		const IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(Name);
		return Var ? static_cast<double>(Var->GetFloat()) : Fallback;
	}

	/** What was drawing and how frames were paced — the conditions a measurement was taken under. */
	TSharedRef<FJsonObject> GpuDescribeContext()
	{
		TSharedRef<FJsonObject> Ctx = MakeShared<FJsonObject>();
		Ctx->SetNumberField(TEXT("engine_frame"), static_cast<double>(GFrameCounter));
		const bool bPieActive = GEditor && GEditor->PlayWorld != nullptr;
		Ctx->SetBoolField(TEXT("pie_active"), bPieActive);

		Ctx->SetStringField(TEXT("rhi_name"), GDynamicRHI ? GDynamicRHI->GetName() : TEXT(""));
		Ctx->SetStringField(TEXT("adapter_name"), GRHIAdapterName);
		Ctx->SetBoolField(TEXT("gpu_timestamps_supported"), GSupportsTimestampRenderQueries);

		Ctx->SetObjectField(TEXT("render_resolution"), GpuSizeJson(GPixelRenderCounters.GetRenderResolution()));
		Ctx->SetNumberField(TEXT("resolution_fraction"), static_cast<double>(GPixelRenderCounters.GetResolutionFraction()));

		if (GEngine && GEngine->GameViewport)
		{
			FVector2D GameSize(0.0, 0.0);
			GEngine->GameViewport->GetViewportSize(GameSize);
			Ctx->SetObjectField(TEXT("game_viewport_size"),
				GpuSizeJson(FIntPoint(FMath::RoundToInt32(GameSize.X), FMath::RoundToInt32(GameSize.Y))));
		}
		else
		{
			Ctx->SetField(TEXT("game_viewport_size"), MakeShared<FJsonValueNull>());
		}

		// Every visible realtime level viewport draws a full scene each frame on top of PIE.
		TArray<TSharedPtr<FJsonValue>> LevelViewports;
		int32 RealtimeVisible = 0;
		if (GEditor)
		{
			for (const FLevelEditorViewportClient* Client : GEditor->GetLevelViewportClients())
			{
				if (!Client)
				{
					continue;
				}
				TSharedPtr<FJsonObject> Vp = MakeShared<FJsonObject>();
				const bool bRealtime = Client->IsRealtime();
				const bool bVisible = Client->IsVisible();
				Vp->SetBoolField(TEXT("realtime"), bRealtime);
				Vp->SetBoolField(TEXT("visible"), bVisible);
				Vp->SetObjectField(TEXT("size"), GpuSizeJson(Client->Viewport ? Client->Viewport->GetSizeXY() : FIntPoint::ZeroValue));
				LevelViewports.Add(MakeShared<FJsonValueObject>(Vp));
				if (bRealtime && bVisible)
				{
					++RealtimeVisible;
				}
			}
		}
		Ctx->SetArrayField(TEXT("level_viewports"), LevelViewports);
		Ctx->SetNumberField(TEXT("realtime_level_viewports"), RealtimeVisible);

		Ctx->SetNumberField(TEXT("vsync"), GpuCvarInt(TEXT("r.VSync"), -1));
		Ctx->SetNumberField(TEXT("max_fps"), GpuCvarFloat(TEXT("t.MaxFPS"), -1.0));
		Ctx->SetBoolField(TEXT("fixed_time_step"), FApp::UseFixedTimeStep());

		Ctx->SetNumberField(TEXT("shader_jobs_remaining"), GShaderCompilingManager ? GShaderCompilingManager->GetNumRemainingJobs() : 0);
		Ctx->SetNumberField(TEXT("pso_precache_requests"), static_cast<double>(PipelineStateCache::NumActivePrecacheRequests()));

		Ctx->SetObjectField(TEXT("unattended"), MCPUnattended::DescribeStatus());
		if (bPieActive)
		{
			Ctx->SetObjectField(TEXT("pie_window"), MCPUnattended::DescribePieWindow());
		}
		return Ctx;
	}

	/** Pop every GPU frame the profiler pushed since the last call; keep them while sampling. */
	static void GpuDrainHistory(FGpuSampler& S, bool bKeep)
	{
		uint64 Cycles64 = 0;
		for (int32 Guard = 0; Guard < 64; ++Guard)
		{
			const FRHIGPUFrameTimeHistory::EResult Popped = S.GpuHistory.PopFrameCycles(Cycles64);
			if (Popped == FRHIGPUFrameTimeHistory::EResult::Empty)
			{
				break;
			}
			if (bKeep)
			{
				if (Popped == FRHIGPUFrameTimeHistory::EResult::Disjoint)
				{
					++S.GpuDisjoint;
				}
				S.GpuMs.Add(FPlatformTime::ToMilliseconds64(Cycles64));
			}
		}
	}

	static void GpuBeginCsv(FGpuSampler& S)
	{
#if CSV_PROFILER_STATS
		FCsvProfiler* Csv = FCsvProfiler::Get();
		if (!Csv)
		{
			S.CsvStatus = TEXT("unavailable");
			S.CsvProblem = TEXT("The CSV profiler is not available in this editor process.");
			return;
		}
		if (Csv->IsCapturing() || Csv->IsEndCapturePending() || Csv->IsWritingFile())
		{
			S.CsvStatus = TEXT("busy");
			S.CsvProblem = TEXT("Another CSV profiler capture (csvprofile / -csvCaptureFrames) is running or being written; it was left alone, so there is no pass breakdown for this sample.");
			return;
		}
		if (IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(TEXT("r.GPUCsvStatsEnabled")))
		{
			S.OldCsvCvarValue = Var->GetInt();
			if (S.OldCsvCvarValue == 0)
			{
				Var->Set(1, ECVF_SetByCode);
				S.bRestoreCsvCvar = true;
				if (Var->GetInt() == 0)
				{
					S.CsvProblem = TEXT("r.GPUCsvStatsEnabled could not be switched on (it was set at a higher priority), so the capture carries no GPU pass columns.");
				}
			}
		}
		else
		{
			S.CsvProblem = TEXT("r.GPUCsvStatsEnabled does not exist in this build, so the capture may carry no GPU pass columns.");
		}
		S.CsvFolder = FPaths::ConvertRelativePathToFull(FPaths::ProjectSavedDir() / TEXT("Profiling") / TEXT("MCPGpuSample") / S.Id);
		IFileManager::Get().MakeDirectory(*S.CsvFolder, /*Tree=*/true);
		Csv->BeginCapture(-1, S.CsvFolder, FString(), ECsvProfilerFlags::None);
		S.bCsvOurs = true;
		S.CsvStatus = TEXT("starting");
#else
		S.CsvStatus = TEXT("not_compiled");
		S.CsvProblem = TEXT("This editor build has no CSV profiler stats (CSV_PROFILER_STATS is 0), so GPU pass timings cannot be captured.");
#endif
	}

	static void GpuRestoreCsvCvar(FGpuSampler& S)
	{
		if (!S.bRestoreCsvCvar)
		{
			return;
		}
		S.bRestoreCsvCvar = false;
		if (IConsoleVariable* Var = IConsoleManager::Get().FindConsoleVariable(TEXT("r.GPUCsvStatsEnabled")))
		{
			Var->Set(S.OldCsvCvarValue, ECVF_SetByCode);
		}
	}

	/** Note the frame the capture actually began on (BeginCapture takes effect at a frame start). */
	static void GpuPollCsvStarted(FGpuSampler& S)
	{
#if CSV_PROFILER_STATS
		if (S.bCsvOurs && S.CsvStatus == TEXT("starting") && FCsvProfiler::Get()->IsCapturing())
		{
			S.CsvStatus = TEXT("capturing");
			S.CsvFirstFrameIndex = S.FrameMs.Num();
		}
#else
		(void)S;
#endif
	}

	/** One step of ending our CSV capture. True once the CSV side is settled (written, failed or unused). */
	static bool GpuStepCsvFinish(FGpuSampler& S, double Now)
	{
#if CSV_PROFILER_STATS
		if (!S.bCsvOurs)
		{
			return true;
		}
		FCsvProfiler* Csv = FCsvProfiler::Get();
		const bool bOverdue = Now - S.FinishStartSeconds > GpuCsvSettleSeconds;
		if (S.CsvStatus == TEXT("starting"))
		{
			if (Csv->IsCapturing())
			{
				S.CsvStatus = TEXT("capturing"); // started late: ended right below
			}
			else if (bOverdue)
			{
				S.CsvStatus = TEXT("failed");
				S.CsvProblem = FString::Printf(TEXT("The CSV capture had not started %.0f s after the frames were in (the profiler could not create its file under %s, or it was busy)."),
					GpuCsvSettleSeconds, *S.CsvFolder);
				S.bCsvOurs = false;
				return true;
			}
			else
			{
				return false;
			}
		}
		if (S.CsvStatus == TEXT("capturing") && !S.bCsvEndRequested)
		{
			S.bCsvEndRequested = true;
			S.CsvFuture = Csv->EndCapture();
			if (!S.CsvFuture.IsValid())
			{
				S.CsvStatus = TEXT("failed");
				S.CsvProblem = TEXT("FCsvProfiler::EndCapture returned no result (no capture was in progress when it was ended).");
				S.bCsvOurs = false;
				return true;
			}
			S.CsvStatus = TEXT("writing");
			return false;
		}
		if (S.CsvStatus == TEXT("writing"))
		{
			if (S.CsvFuture.IsReady())
			{
				FString Written = S.CsvFuture.Get();
				if (Written.IsEmpty())
				{
					Written = Csv->GetOutputFilename();
				}
				S.CsvFile = FPaths::ConvertRelativePathToFull(Written);
				S.CsvStatus = TEXT("written");
				return true;
			}
			if (bOverdue)
			{
				S.CsvStatus = TEXT("write_timeout");
				S.CsvFile = FPaths::ConvertRelativePathToFull(Csv->GetOutputFilename());
				S.CsvProblem = FString::Printf(TEXT("The CSV file was still being written %.0f s after the capture ended; it may appear later at csv_file."), GpuCsvSettleSeconds);
				return true;
			}
			return false;
		}
		return true;
#else
		(void)S;
		(void)Now;
		return true;
#endif
	}

	void GpuBeginSampling(FGpuSampler& S, double Now)
	{
		GpuDrainHistory(S, /*bKeep=*/false); // GPU frames of the warm-up (or older) are not part of the sample
		S.SamplingStartSeconds = Now;
		S.Phase = EGpuPhase::Sampling;
		if (S.bPassBreakdown)
		{
			GpuBeginCsv(S);
		}
	}

	static void GpuBeginFinishing(FGpuSampler& S, double Now)
	{
		if (S.SamplingEndSeconds <= 0.0)
		{
			S.SamplingEndSeconds = Now;
		}
		S.FinishStartSeconds = Now;
		S.Phase = EGpuPhase::Finishing;
	}

	static void GpuRecordFrame(FGpuSampler& S)
	{
		S.FrameMs.Add((FApp::GetCurrentTime() - FApp::GetLastTime()) * 1000.0);
		S.GameMs.Add(static_cast<double>(FPlatformTime::ToMilliseconds(GGameThreadTime)));
		S.RenderMs.Add(static_cast<double>(FPlatformTime::ToMilliseconds(GRenderThreadTime)));
		S.RhiMs.Add(static_cast<double>(FPlatformTime::ToMilliseconds(GRHIThreadTime)));
		S.DrawCalls.Add(GNumDrawCallsRHI[0]);
		S.Primitives.Add(GNumPrimitivesDrawnRHI[0]);
		GpuDrainHistory(S, /*bKeep=*/true);

		const FIntPoint Resolution = GPixelRenderCounters.GetRenderResolution();
		if (S.FrameMs.Num() == 1)
		{
			S.FirstRenderResolution = Resolution;
		}
		else if (Resolution != S.LastRenderResolution)
		{
			S.bResolutionChanged = true;
		}
		S.LastRenderResolution = Resolution;
		S.LastResolutionFraction = static_cast<double>(GPixelRenderCounters.GetResolutionFraction());
	}

	static void GpuComplete(const TSharedRef<FGpuSampler>& S)
	{
		GpuRestoreCsvCvar(*S);
		S->ContextAtEnd = GpuDescribeContext();
		if (!S->Failure.IsEmpty())
		{
			S->Phase = EGpuPhase::Failed;
		}
		else
		{
			S->Phase = S->bCancelRequested ? EGpuPhase::Cancelled : EGpuPhase::Done;
		}
		TSharedPtr<FGpuSampler>& Active = GpuActiveSampler();
		if (Active.Get() == &S.Get())
		{
			Active.Reset();
		}
		TArray<TSharedPtr<FGpuSampler>>& Finished = GpuFinishedSamplers();
		Finished.Add(S);
		while (Finished.Num() > GpuMaxKeptSamples)
		{
			Finished.RemoveAt(0);
		}
	}

	/** The per-frame step, from the core ticker. True to run again next frame. */
	bool GpuTick(const TSharedRef<FGpuSampler>& S)
	{
		const double Now = FPlatformTime::Seconds();
		const bool bTimedOut = Now - S->StartSeconds > S->TimeoutSeconds;
		switch (S->Phase)
		{
		case EGpuPhase::WarmingUp:
		case EGpuPhase::Sampling:
			if (S->bCancelRequested)
			{
				GpuBeginFinishing(*S, Now);
				return true;
			}
			if (bTimedOut)
			{
				S->Failure = FString::Printf(
					TEXT("editor_gpu_sample: only %d warm-up and %d of %d sampled frames ran in %.0f s."),
					S->WarmupSeen, S->FrameMs.Num(), S->Frames, S->TimeoutSeconds);
				S->FailureHint = TEXT("The editor is ticking slowly or not at all (a blocked game thread, a modal dialog, the 3 fps background throttle — see context.unattended.throttle). Enable unattended mode (editor_set_unattended) or bring the editor forward, lower frames/warmup_frames, or raise timeout_seconds.");
				GpuBeginFinishing(*S, Now);
				return true;
			}
			if (S->Phase == EGpuPhase::WarmingUp)
			{
				++S->WarmupSeen;
				if (S->WarmupSeen >= S->WarmupFrames)
				{
					GpuBeginSampling(*S, Now);
				}
				return true;
			}
			GpuPollCsvStarted(*S);
			GpuRecordFrame(*S);
			if (S->FrameMs.Num() >= S->Frames)
			{
				S->SamplingEndSeconds = Now;
				GpuBeginFinishing(*S, Now);
			}
			return true;
		case EGpuPhase::Finishing:
			if (!GpuStepCsvFinish(*S, Now))
			{
				return true;
			}
			GpuComplete(S);
			return false;
		default:
			return false;
		}
	}
}
