// Unattended mode — see MCPUnattended.h for what it changes and why.
//
// Engine references (UE 5.7), read before writing this file:
//   - Editor/UnrealEd/Private/EditorEngine.cpp:5014-5074 UEditorEngine::ShouldThrottleCPUUsage —
//     the ShouldDisableCPUThrottlingDelegates loop runs first (:5027); otherwise, when the
//     application is not foreground and has no focus, it throttles if
//     bThrottleCPUWhenNotForeground is set OR AreAllWindowsHidden() (every window minimized).
//   - EditorEngine.cpp:2526-2563 UEditorEngine::GetMaxTickRate — 3.0 while throttled.
//   - Editor/UnrealEd/Classes/Editor/EditorEngine.h:661-662 — FShouldDisableCPUThrottling /
//     ShouldDisableCPUThrottlingDelegates (public).
//   - Runtime/Engine/Private/UnrealEngine.cpp:12859 UEngine::AreAllWindowsHidden (public).
//   - Editor/UnrealEd/Private/PlayLevel.cpp:3324-3404 GeneratePIEViewportWindow — a
//     CustomPIEWindow is used as is: the engine neither adds it to Slate nor brings it
//     to front; EndPlayMap destroys it like its own (:765-779).
//   - Runtime/ApplicationCore/Private/Windows/WindowsWindow.cpp:710-729 FWindowsWindow::Show —
//     ActivationPolicy Never → SW_SHOWNOACTIVATE; :293 SWP_NOACTIVATE on style change.
//   - Runtime/Slate/Private/Framework/Application/SlateApplication.cpp:1934-1941 AddWindow —
//     SetWindowFocus only when the window IsFocusedInitially (FocusWhenFirstShown).
//   - SlateApplication.cpp:2640-2660 RegisterGameViewport — focuses the native window only
//     while the application is active.

#include "MCPUnattended.h"

#include "Commands/MCPCommonUtils.h"
#include "Containers/Ticker.h"
#include "Editor.h"
#include "Editor/EditorEngine.h"
#include "Editor/EditorPerformanceSettings.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "Framework/Application/SlateApplication.h"
#include "HAL/CriticalSection.h"
#include "HAL/PlatformApplicationMisc.h"
#include "HAL/PlatformMisc.h"
#include "HAL/PlatformTime.h"
#include "Misc/App.h"
#include "Misc/CommandLine.h"
#include "Misc/Parse.h"
#include "Misc/ScopeLock.h"
#include "Settings/LevelEditorPlaySettings.h"
#include "UnrealClient.h"
#include "Widgets/SWindow.h"

#include <atomic>

#if PLATFORM_WINDOWS
#include "Windows/AllowWindowsPlatformTypes.h"
#include <Windows.h>
#include <dwmapi.h>
#include "Windows/HideWindowsPlatformTypes.h"
#endif

// A NAMED namespace NESTED in MCPUnattended, not an anonymous one: in a unity build several
// .cpp files share one translation unit and other files have anonymous-namespace helpers with
// the same names (Shared, EndPieHandle, ...). The using-directive inside MCPUnattended below
// makes these names members of MCPUnattended for lookup, so they are found before the global
// (anonymous-namespace) ones and never ambiguous with them.
namespace MCPUnattended::Private
{
	/** Frame-rate window the snapshot averages over. */
	constexpr double FrameWindowSeconds = 2.0;
	/** Smallest viewport side remembered as "the size the PIE window had". */
	constexpr int32 MinRememberedViewportSide = 64;
	/** A pie_start whose session never began stops counting as harness PIE after this. */
	constexpr double HarnessPieStartGraceSeconds = 30.0;

	struct FSnapshot
	{
		bool bValid = false;
		double TakenSeconds = 0.0;
		bool bSettingThrottle = false;
		bool bForeground = false;
		bool bHasFocus = false;
		bool bAllWindowsHidden = false;
		bool bOverrideActive = false;
		bool bThrottled = false;
		bool bPieActive = false;
		bool bHarnessPie = false;
		int32 Samples = 0;
		double Fps = 0.0;
		double AvgDeltaMs = 0.0;
		double MaxDeltaMs = 0.0;
		double SpanSeconds = 0.0;
	};

	struct FShared
	{
		FCriticalSection CS;
		FString Source = TEXT("off");
		FSnapshot Snapshot;
	};

	FShared& Shared()
	{
		static FShared Instance;
		return Instance;
	}

	// Written on the game thread, read from any thread.
	std::atomic<bool> bUnattendedEnabled{ false };

	// Game thread only.
	bool bStarted = false;
	bool bHarnessPie = false;
	double HarnessPieRequestedSeconds = 0.0;
	FDelegateHandle ThrottleOptOutHandle;
	FTSTicker::FDelegateHandle SamplerHandle;
	FDelegateHandle EndPieHandle;
	FDelegateHandle CancelPieHandle;
	FIntPoint LastUsableViewportSize = FIntPoint::ZeroValue;
	TWeakPtr<SWindow> HarnessPieWindow;
	TArray<TPair<double, float>> Deltas;

	bool ShouldDisableThrottle()
	{
		return bUnattendedEnabled.load() || bHarnessPie;
	}

	bool IsTruthy(const FString& Value)
	{
		const FString V = Value.TrimStartAndEnd();
		return V == TEXT("1") || V.Equals(TEXT("true"), ESearchCase::IgnoreCase) ||
			V.Equals(TEXT("yes"), ESearchCase::IgnoreCase) || V.Equals(TEXT("on"), ESearchCase::IgnoreCase);
	}

	/**
	 * A window created for a session that never started would stay open for good: the
	 * engine destroys a CustomPIEWindow only when the session that adopted it ends.
	 */
	void DestroyOrphanPieWindow()
	{
		const TSharedPtr<SWindow> Orphan = HarnessPieWindow.Pin();
		HarnessPieWindow.Reset();
		if (Orphan.IsValid() && FSlateApplication::IsInitialized() && !(GEditor && GEditor->IsPlaySessionInProgress()))
		{
			FSlateApplication::Get().RequestDestroyWindow(Orphan.ToSharedRef());
		}
	}

	void OnPieEnded(const bool /*bIsSimulating*/)
	{
		bHarnessPie = false;
	}

	/** The PIE game viewport's native window handle, or null. */
	void* PieWindowHandle(TSharedPtr<SWindow>* OutWindow = nullptr)
	{
		if (!GEngine || !GEngine->GameViewport || !GEditor || !GEditor->IsPlaySessionInProgress())
		{
			return nullptr;
		}
		const TSharedPtr<SWindow> Window = GEngine->GameViewport->GetWindow();
		if (OutWindow)
		{
			*OutWindow = Window;
		}
		if (!Window.IsValid() || !Window->GetNativeWindow().IsValid())
		{
			return nullptr;
		}
		return Window->GetNativeWindow()->GetOSWindowHandle();
	}

	bool SampleFrame(float DeltaSeconds)
	{
		const double Now = FPlatformTime::Seconds();
		Deltas.Emplace(Now, DeltaSeconds);
		int32 FirstKept = 0;
		while (FirstKept < Deltas.Num() && Now - Deltas[FirstKept].Key > FrameWindowSeconds)
		{
			++FirstKept;
		}
		if (FirstKept > 0)
		{
			Deltas.RemoveAt(0, FirstKept, EAllowShrinking::No);
		}

		// A pie_start whose request never turned into a session stops holding the override.
		const bool bPieActive = GEditor && GEditor->IsPlaySessionInProgress();
		if (bHarnessPie && !bPieActive && Now - HarnessPieRequestedSeconds > HarnessPieStartGraceSeconds)
		{
			bHarnessPie = false;
			DestroyOrphanPieWindow();
		}

		// The size the PIE viewport had while it could be looked at — the default size of
		// an offscreen capture once the window is minimized.
		if (bPieActive && GEngine && GEngine->GameViewport && GEngine->GameViewport->Viewport)
		{
			const FIntPoint Size = GEngine->GameViewport->Viewport->GetSizeXY();
			const TSharedPtr<SWindow> Window = GEngine->GameViewport->GetWindow();
			const bool bMinimized = Window.IsValid() && Window->IsWindowMinimized();
			if (!bMinimized && Size.X >= MinRememberedViewportSide && Size.Y >= MinRememberedViewportSide)
			{
				LastUsableViewportSize = Size;
			}
		}

		FSnapshot S;
		S.bValid = true;
		S.TakenSeconds = Now;
		S.bSettingThrottle = GetDefault<UEditorPerformanceSettings>()->bThrottleCPUWhenNotForeground != 0;
		S.bForeground = FPlatformApplicationMisc::IsThisApplicationForeground();
		S.bHasFocus = FApp::HasFocus();
		S.bAllWindowsHidden = GEngine ? GEngine->AreAllWindowsHidden() : false;
		S.bOverrideActive = ShouldDisableThrottle();
		S.bThrottled = GEditor ? GEditor->ShouldThrottleCPUUsage() : false;
		S.bPieActive = bPieActive;
		S.bHarnessPie = bHarnessPie;
		S.Samples = Deltas.Num();
		double Sum = 0.0;
		double Max = 0.0;
		for (const TPair<double, float>& D : Deltas)
		{
			Sum += D.Value;
			Max = FMath::Max(Max, static_cast<double>(D.Value));
		}
		S.SpanSeconds = Sum;
		S.Fps = Sum > 0.0 ? Deltas.Num() / Sum : 0.0;
		S.AvgDeltaMs = Deltas.Num() > 0 ? Sum / Deltas.Num() * 1000.0 : 0.0;
		S.MaxDeltaMs = Max * 1000.0;
		{
			FScopeLock Lock(&Shared().CS);
			Shared().Snapshot = S;
		}
		return true;
	}

	TSharedRef<FJsonObject> SizeJson(const FIntPoint& Size)
	{
		TSharedRef<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetNumberField(TEXT("x"), Size.X);
		Obj->SetNumberField(TEXT("y"), Size.Y);
		return Obj;
	}
}

namespace MCPUnattended
{
	using namespace Private;

	void Startup(bool bEditorInteractive)
	{
		if (!bStarted)
		{
			bStarted = true;
			// Startup configuration. The tool can change it later.
			const FString Env = FPlatformMisc::GetEnvironmentVariable(TEXT("UNREAL_MCP_UNATTENDED"));
			if (IsTruthy(Env))
			{
				SetEnabled(true, TEXT("env"));
			}
			else if (FParse::Param(FCommandLine::Get(), TEXT("MCPUnattended")))
			{
				SetEnabled(true, TEXT("command_line"));
			}
			EndPieHandle = FEditorDelegates::EndPIE.AddStatic(&OnPieEnded);
			CancelPieHandle = FEditorDelegates::CancelPIE.AddLambda([]()
				{
					bHarnessPie = false;
					DestroyOrphanPieWindow();
				});
		}

		// GEditor exists once the editor is interactive (and may already at subsystem init).
		if (GEditor && !ThrottleOptOutHandle.IsValid())
		{
			UEditorEngine::FShouldDisableCPUThrottling OptOut =
				UEditorEngine::FShouldDisableCPUThrottling::CreateStatic(&ShouldDisableThrottle);
			ThrottleOptOutHandle = OptOut.GetHandle();
			GEditor->ShouldDisableCPUThrottlingDelegates.Add(MoveTemp(OptOut));
		}
		if (bEditorInteractive && !SamplerHandle.IsValid())
		{
			SamplerHandle = FTSTicker::GetCoreTicker().AddTicker(
				FTickerDelegate::CreateStatic(&SampleFrame), 0.0f);
		}
	}

	void Shutdown()
	{
		if (SamplerHandle.IsValid())
		{
			FTSTicker::GetCoreTicker().RemoveTicker(SamplerHandle);
			SamplerHandle.Reset();
		}
		if (ThrottleOptOutHandle.IsValid())
		{
			if (GEditor)
			{
				const FDelegateHandle Handle = ThrottleOptOutHandle;
				GEditor->ShouldDisableCPUThrottlingDelegates.RemoveAll(
					[Handle](const UEditorEngine::FShouldDisableCPUThrottling& D) { return D.GetHandle() == Handle; });
			}
			ThrottleOptOutHandle.Reset();
		}
		if (EndPieHandle.IsValid())
		{
			FEditorDelegates::EndPIE.Remove(EndPieHandle);
			EndPieHandle.Reset();
		}
		if (CancelPieHandle.IsValid())
		{
			FEditorDelegates::CancelPIE.Remove(CancelPieHandle);
			CancelPieHandle.Reset();
		}
		bStarted = false;
	}

	bool IsEnabled()
	{
		return bUnattendedEnabled.load();
	}

	void SetEnabled(bool bEnabled, const FString& Source)
	{
		bUnattendedEnabled.store(bEnabled);
		FScopeLock Lock(&Shared().CS);
		Shared().Source = bEnabled ? Source : FString(TEXT("off"));
	}

	void NoteHarnessPieRequested()
	{
		bHarnessPie = true;
		HarnessPieRequestedSeconds = FPlatformTime::Seconds();
	}

	TSharedRef<FJsonObject> DescribeStatus()
	{
		FSnapshot S;
		FString Source;
		{
			FScopeLock Lock(&Shared().CS);
			S = Shared().Snapshot;
			Source = Shared().Source;
		}
		TSharedRef<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetBoolField(TEXT("enabled"), bUnattendedEnabled.load());
		Obj->SetStringField(TEXT("source"), Source);
		if (!S.bValid)
		{
			// Before the first sampled frame (editor still booting).
			Obj->SetField(TEXT("throttle"), MakeShared<FJsonValueNull>());
			Obj->SetField(TEXT("frame_rate"), MakeShared<FJsonValueNull>());
			return Obj;
		}

		// What the engine would do on its own: throttle when not foreground and without
		// focus, if the setting is on or every window is minimized.
		const bool bWouldThrottle = !S.bForeground && !S.bHasFocus && (S.bSettingThrottle || S.bAllWindowsHidden);
		TSharedRef<FJsonObject> Throttle = MakeShared<FJsonObject>();
		Throttle->SetBoolField(TEXT("throttled"), S.bThrottled);
		Throttle->SetBoolField(TEXT("harness_override_active"), S.bOverrideActive);
		Throttle->SetStringField(TEXT("override_reason"),
			!S.bOverrideActive ? TEXT("") : (bUnattendedEnabled.load() ? TEXT("unattended_mode") : TEXT("pie_started_by_harness")));
		Throttle->SetBoolField(TEXT("engine_would_throttle"), bWouldThrottle);
		Throttle->SetBoolField(TEXT("setting_throttle_cpu_when_not_foreground"), S.bSettingThrottle);
		Throttle->SetBoolField(TEXT("app_foreground"), S.bForeground);
		Throttle->SetBoolField(TEXT("app_has_focus"), S.bHasFocus);
		Throttle->SetBoolField(TEXT("all_windows_minimized"), S.bAllWindowsHidden);
		Obj->SetObjectField(TEXT("throttle"), Throttle);

		TSharedRef<FJsonObject> Rate = MakeShared<FJsonObject>();
		Rate->SetNumberField(TEXT("fps"), FMath::RoundToDouble(S.Fps * 10.0) / 10.0);
		Rate->SetNumberField(TEXT("avg_frame_ms"), FMath::RoundToDouble(S.AvgDeltaMs * 10.0) / 10.0);
		Rate->SetNumberField(TEXT("max_frame_ms"), FMath::RoundToDouble(S.MaxDeltaMs * 10.0) / 10.0);
		Rate->SetNumberField(TEXT("frames"), S.Samples);
		Rate->SetNumberField(TEXT("window_seconds"), FrameWindowSeconds);
		Rate->SetBoolField(TEXT("pie_active"), S.bPieActive);
		Rate->SetNumberField(TEXT("sampled_ms_ago"),
			FMath::RoundToDouble((FPlatformTime::Seconds() - S.TakenSeconds) * 1000.0));
		Obj->SetObjectField(TEXT("frame_rate"), Rate);
		return Obj;
	}

	void AppendStatus(const TSharedRef<FJsonObject>& Result)
	{
		Result->SetObjectField(TEXT("unattended"), DescribeStatus());
	}

	TSharedPtr<SWindow> CreateNonActivatingPieWindow(FString& OutNote)
	{
		int32 NumClients = 1;
		GetDefault<ULevelEditorPlaySettings>()->GetPlayNumberOfClients(NumClients);
		return CreateNonActivatingPieWindowForClients(NumClients, OutNote);
	}

	TSharedPtr<SWindow> CreateNonActivatingPieWindowForClients(int32 NumClients, FString& OutNote)
	{
		return CreateNonActivatingPieWindowForSession(nullptr, NumClients, OutNote);
	}

	TSharedPtr<SWindow> CreateNonActivatingPieWindowForSession(const ULevelEditorPlaySettings* SessionSettings, int32 NumClients, FString& OutNote)
	{
		OutNote.Reset();
		if (!FSlateApplication::IsInitialized())
		{
			OutNote = TEXT("no Slate application: the engine's default PIE window is used");
			return nullptr;
		}
		// The session's settings (a pie_start window size lives only there), else the CDO.
		const ULevelEditorPlaySettings* PlaySettings = SessionSettings ? SessionSettings : GetDefault<ULevelEditorPlaySettings>();
		if (NumClients > 1)
		{
			// Every PIE instance would be put into the one CustomPIEWindow.
			OutNote = FString::Printf(
				TEXT("%d PIE clients are configured: each needs its own window, so the engine's default (activating) PIE windows are used"),
				NumClients);
			return nullptr;
		}

		const FIntPoint ClientSize(
			PlaySettings->NewWindowWidth > 0 ? PlaySettings->NewWindowWidth : 1280,
			PlaySettings->NewWindowHeight > 0 ? PlaySettings->NewWindowHeight : 720);
		const FText Title = FText::FromString(FString::Printf(TEXT("%s Preview [unattended]"), FApp::GetProjectName()));

		TSharedRef<SWindow> Window = SNew(SWindow)
			.Title(Title)
			.Tag("PIEWindow")
			.ClientSize(FVector2D(ClientSize.X, ClientSize.Y))
			.AutoCenter(EAutoCenter::PreferredWorkArea)
			.SaneWindowPlacement(true)
			.SizingRule(ESizingRule::UserSized)
			.AdjustInitialSizeAndPositionForDPIScale(false)
			.ActivationPolicy(EWindowActivationPolicy::Never)
			.FocusWhenFirstShown(false);
		Window->SetAllowFastUpdate(true);
		FSlateApplication::Get().AddWindow(Window, /*bShowImmediately=*/true);

#if PLATFORM_WINDOWS
		// Below every other window: shown, never activated, never in front of the owner's work.
		if (Window->GetNativeWindow().IsValid())
		{
			if (HWND Hwnd = static_cast<HWND>(Window->GetNativeWindow()->GetOSWindowHandle()))
			{
				::SetWindowPos(Hwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
			}
		}
#endif
		HarnessPieWindow = Window;
		OutNote = FString::Printf(
			TEXT("PIE window created by the harness: shown without activation, not focused, at the bottom of the z-order, %d x %d"),
			ClientSize.X, ClientSize.Y);
		return Window;
	}

	FString PlannedPieWindow(bool bInLevelViewport)
	{
		int32 NumClients = 1;
		GetDefault<ULevelEditorPlaySettings>()->GetPlayNumberOfClients(NumClients);
		return PlannedPieWindowForClients(bInLevelViewport, NumClients);
	}

	FString PlannedPieWindowForClients(bool bInLevelViewport, int32 NumClients)
	{
		if (bInLevelViewport)
		{
			return TEXT("level_viewport");
		}
		if (!IsEnabled())
		{
			return TEXT("engine_default");
		}
		return NumClients > 1 ? TEXT("engine_default_multi_client") : TEXT("harness_non_activating");
	}

	bool IsPieWindowMinimized()
	{
		TSharedPtr<SWindow> Window;
		void* Handle = PieWindowHandle(&Window);
		if (Window.IsValid() && Window->IsWindowMinimized())
		{
			return true;
		}
#if PLATFORM_WINDOWS
		return Handle && ::IsIconic(static_cast<HWND>(Handle));
#else
		return false;
#endif
	}

	bool IsPieWindowCloaked()
	{
#if PLATFORM_WINDOWS
		void* Handle = PieWindowHandle();
		if (!Handle)
		{
			return false;
		}
		DWORD Cloaked = 0;
		if (SUCCEEDED(::DwmGetWindowAttribute(static_cast<HWND>(Handle), DWMWA_CLOAKED, &Cloaked, sizeof(Cloaked))))
		{
			return Cloaked != 0;
		}
#endif
		return false;
	}

	TSharedRef<FJsonObject> DescribePieWindow()
	{
		TSharedRef<FJsonObject> Obj = MakeShared<FJsonObject>();
		TSharedPtr<SWindow> Window;
		void* Handle = PieWindowHandle(&Window);
		Obj->SetBoolField(TEXT("exists"), Handle != nullptr);
		if (!Handle)
		{
			return Obj;
		}
		Obj->SetBoolField(TEXT("created_by_harness"), Window.IsValid() && HarnessPieWindow.Pin() == Window);
		Obj->SetBoolField(TEXT("minimized"), IsPieWindowMinimized());
		Obj->SetBoolField(TEXT("cloaked"), IsPieWindowCloaked());

		// Three sizes, three meanings (GAP-131 follow-up; UE 5.7 source):
		//  - client_size: Slate's client area, SWindow::GetClientSizeInScreen (SWindow.cpp:869-889) =
		//    the window minus the Slate-drawn border (Window style BorderPadding 3 px a side,
		//    StarshipCoreStyle.cpp:820) and the NOMINAL title bar (SWindowDefs::DefaultTitleBarSize
		//    34, SWindow.h:97). The same quantity as the Play settings' NewWindowWidth/Height, as
		//    SWindow ClientSize(...) at creation (PlayLevel.cpp:3335, GetWindowSizeFromClientSize
		//    SWindow.cpp:193-232) and as the size EndPlayMap stores back (PlayLevel.cpp:3433) — so it
		//    equals a pie_start window_width/window_height request.
		//  - viewport_size: the game viewport's render size in pixels (FViewport::GetSizeXY) — what a
		//    screenshot measures. The title bar is laid out at its MEASURED height (AutoHeight slot,
		//    SWindow.cpp:553-562; content-sized in SWindowTitleBar.cpp:316-357), not the nominal 34
		//    the size conversion assumed (the engine's own "@todo ... Don't use a hard-coded size!",
		//    SWindow.cpp:555), so the viewport can differ from client_size in height by that
		//    difference — the engine's own PIE windows behave identically.
		//  - os_client_size: Win32 GetClientRect. UE draws its own border and title bar (no OS
		//    border, PlayLevel.cpp:3316/3337), so this is the WHOLE window: client_size + {6, 40} at 100% DPI.
		if (Window.IsValid())
		{
			const FVector2f SlateClient = Window->GetClientSizeInScreen();
			Obj->SetObjectField(TEXT("client_size"), SizeJson(FIntPoint(FMath::RoundToInt(SlateClient.X), FMath::RoundToInt(SlateClient.Y))));
		}
		if (GEngine && GEngine->GameViewport && GEngine->GameViewport->Viewport)
		{
			Obj->SetObjectField(TEXT("viewport_size"), SizeJson(GEngine->GameViewport->Viewport->GetSizeXY()));
		}
#if PLATFORM_WINDOWS
		const HWND Hwnd = static_cast<HWND>(Handle);
		Obj->SetBoolField(TEXT("foreground"), ::GetForegroundWindow() == Hwnd);
		RECT Client = {};
		::GetClientRect(Hwnd, &Client);
		Obj->SetObjectField(TEXT("os_client_size"), SizeJson(FIntPoint(Client.right - Client.left, Client.bottom - Client.top)));
#endif
		return Obj;
	}

	FIntPoint GetLastUsablePieViewportSize()
	{
		return LastUsableViewportSize;
	}

	TSharedPtr<FJsonObject> HandleSetUnattended(const TSharedPtr<FJsonObject>& Params)
	{
		bool bEnabled = false;
		if (!Params.IsValid() || !Params->TryGetBoolField(TEXT("enabled"), bEnabled))
		{
			return FMCPCommonUtils::CreateErrorResponse(
				TEXT("Missing 'enabled'"),
				EMCPErrorCode::InvalidArgument,
				TEXT("`enabled` (boolean) is required: true turns unattended mode on for this editor session, false turns it off."));
		}
		const bool bWas = IsEnabled();
		SetEnabled(bEnabled, TEXT("tool"));
		TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
		Result->SetBoolField(TEXT("enabled"), bEnabled);
		Result->SetBoolField(TEXT("previous"), bWas);
		Result->SetBoolField(TEXT("changed"), bWas != bEnabled);
		Result->SetObjectField(TEXT("unattended"), DescribeStatus());
		Result->SetStringField(TEXT("note"),
			TEXT("Takes effect at once for the CPU throttle (the `throttle` block is sampled once per frame, so it shows the change from the next frame on) and for the next pie_start's window. A PIE window that is already open keeps the way it was created."));
		return Result;
	}
}
