#include "MCPEditorState.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPUnattended.h"
#include "Commands/MCPPieWindowSize.h"

#include "Containers/Ticker.h"
#include "CoreGlobals.h"
#include "Editor.h"
#include "Engine/Blueprint.h"
#include "Engine/Engine.h"
#include "Engine/World.h"
#include "Framework/Application/SlateApplication.h"
#include "HAL/CriticalSection.h"
#include "HAL/PlatformProcess.h"
#include "HAL/PlatformTime.h"
#include "Layout/Children.h"
#include "Misc/ScopeLock.h"
#include "UObject/Package.h"
#include "UObject/UObjectIterator.h"
#include "Widgets/Input/SButton.h"
#include "Widgets/SWidget.h"
#include "Widgets/SWindow.h"
#include "Widgets/Text/STextBlock.h"

// Engine references (UE 5.7), read before writing this file:
//   - Runtime/Slate/Private/Framework/Application/SlateApplication.cpp, FSlateApplication::AddModalWindow:
//       `while (InSlateWindow == GetActiveModalWindow()) { … ModalLoopTickEvent.Broadcast(DeltaTime); … }`
//       — the modal loop runs on the game thread, throttled to 60 Hz, and broadcasts the event on every
//       iteration. Slow-task (progress) windows take the other branch of that function and never
//       broadcast it, so only dialogs that genuinely wait for input are seen here.
//   - Editor/UnrealEd/Private/PlayLevel.cpp:
//       UEditorEngine::StartPlayInEditorSession broadcasts PreBeginPIE, then BeginPIE, then calls
//       FInternalPlayLevelUtils::ResolveDirtyBlueprints and — if any Blueprint is errored —
//       ShowBlueprintErrorDialog, whose first lines are
//       `if (FApp::IsUnattended() || GIsRunningUnattendedScript) { return true; }` (proceed, no dialog).
//       PostPIEStarted is broadcast at the end of the same function; CancelPIE from CancelRequestPlaySession.
//   - Runtime/Slate/Public/Widgets/Input/SButton.h: `SLATE_API void SimulateClick();` (non-shipping builds).

namespace
{
	/** Longest dialog text reported (a Blueprint-errors dialog can list hundreds of assets). */
	const int32 MaxModalTextChars = 4000;
	/** Widget-tree walk limits — a dialog is small; these only bound a pathological tree. */
	const int32 MaxWalkDepth = 64;
	const int32 MaxWalkWidgets = 5000;

	struct FModalRequest
	{
		FString Button;
		int32 ButtonIndex = INDEX_NONE;
		bool bClose = false;
	};

	struct FModalOutcome
	{
		bool bActed = false;
		FString Title;
		FString Pressed;
		FString Error;
		TArray<FString> Buttons;
		/** FSharedState::ModalWindowSerial of the dialog that was acted on. */
		uint32 WindowSerial = 0;
	};

	/** Everything shared between the game thread and the bridge's server thread. */
	struct FSharedState
	{
		FCriticalSection CS;

		// Modal dialog (written by the modal loop tick, read by the server thread).
		double LastModalTickSeconds = 0.0;
		double ModalSinceSeconds = 0.0;
		/** Bumped every time the modal loop is seen running for a DIFFERENT window. */
		uint32 ModalWindowSerial = 0;
		FString ModalTitle;
		FString ModalText;
		TArray<FString> ModalButtons;

		// Dismissal handshake (request written by the server thread, serviced by the modal loop).
		bool bRequestPending = false;
		uint32 RequestSerial = 0;
		uint32 DoneSerial = 0;
		FModalRequest Request;
		FModalOutcome Outcome;

		// Editor map (written on the game thread, read by the server thread).
		FString EditorMap;

		// Deferred-capture refusals: output file path → {message, hint}.
		TMap<FString, TPair<FString, FString>> CaptureFailures;
		// Deferred-capture facts: output file path → details object (handed over whole).
		TMap<FString, TSharedPtr<FJsonObject>> CaptureDetails;

		// The command handler running on the game thread (written there, read by the server thread).
		bool bCommandRunning = false;
		bool bCommandAbandoned = false;
		bool bCommandIsPython = false;
		FString CommandName;
		double CommandStartSeconds = 0.0;
	};

	FSharedState& Shared()
	{
		static FSharedState State;
		return State;
	}

	// ── Game-thread-only state ──────────────────────────────────────────────
	FDelegateHandle ModalTickHandle;
	FDelegateHandle BeginPieHandle;
	FDelegateHandle PostPieStartedHandle;
	FDelegateHandle EndPieHandle;
	FDelegateHandle CancelPieHandle;
	FTSTicker::FDelegateHandle MapRefreshHandle;

	TWeakPtr<SWindow> ScannedWindow;
	double LastScanSeconds = 0.0;
	TArray<TWeakPtr<SButton>> ScannedButtons;

	bool bHasPieMapRecord = false;
	MCPEditorState::FPieMapRecord PieMapRecord;

	bool bUnattendedPieArmed = false;
	double UnattendedPieArmedAt = 0.0;
	bool bUnattendedPieActive = false;
	bool bSavedUnattendedScript = false;

	// ── Widget-tree scan ────────────────────────────────────────────────────

	void CollectText(const TSharedRef<SWidget>& Widget, int32 Depth, int32& Visited, TArray<FString>& OutTexts)
	{
		if (Depth > MaxWalkDepth || ++Visited > MaxWalkWidgets || !Widget->GetVisibility().IsVisible())
		{
			return;
		}
		static const FName TextBlockType(TEXT("STextBlock"));
		if (Widget->GetType() == TextBlockType)
		{
			const FString Text = StaticCastSharedRef<STextBlock>(Widget)->GetText().ToString().TrimStartAndEnd();
			if (!Text.IsEmpty())
			{
				OutTexts.Add(Text);
			}
			return;
		}
		if (FChildren* Children = Widget->GetChildren())
		{
			for (int32 Index = 0; Index < Children->Num(); ++Index)
			{
				CollectText(Children->GetChildAt(Index), Depth + 1, Visited, OutTexts);
			}
		}
	}

	/** Split a dialog's widget tree into body text and labelled buttons. */
	void ScanDialog(const TSharedRef<SWidget>& Widget, int32 Depth, int32& Visited,
		TArray<FString>& OutTexts, TArray<FString>& OutButtonLabels, TArray<TWeakPtr<SButton>>& OutButtons)
	{
		if (Depth > MaxWalkDepth || ++Visited > MaxWalkWidgets || !Widget->GetVisibility().IsVisible())
		{
			return;
		}
		static const FName ButtonType(TEXT("SButton"));
		static const FName TextBlockType(TEXT("STextBlock"));
		const FName Type = Widget->GetType();

		if (Type == ButtonType)
		{
			// A button counts only if it carries a text label: the window's own
			// minimise / close chrome buttons are image-only and are skipped.
			TArray<FString> LabelParts;
			int32 LabelVisited = 0;
			if (FChildren* Children = Widget->GetChildren())
			{
				for (int32 Index = 0; Index < Children->Num(); ++Index)
				{
					CollectText(Children->GetChildAt(Index), 0, LabelVisited, LabelParts);
				}
			}
			const FString Label = FString::Join(LabelParts, TEXT(" ")).TrimStartAndEnd();
			if (!Label.IsEmpty())
			{
				OutButtonLabels.Add(Label);
				OutButtons.Add(StaticCastSharedRef<SButton>(Widget));
			}
			return;
		}
		if (Type == TextBlockType)
		{
			const FString Text = StaticCastSharedRef<STextBlock>(Widget)->GetText().ToString().TrimStartAndEnd();
			if (!Text.IsEmpty())
			{
				OutTexts.Add(Text);
			}
			return;
		}
		if (FChildren* Children = Widget->GetChildren())
		{
			for (int32 Index = 0; Index < Children->Num(); ++Index)
			{
				ScanDialog(Children->GetChildAt(Index), Depth + 1, Visited, OutTexts, OutButtonLabels, OutButtons);
			}
		}
	}

	// ── The modal loop tick (game thread, inside FSlateApplication::AddModalWindow) ──

	void ServiceDismissRequest(const TSharedPtr<SWindow>& Window, const FString& Title, const TArray<FString>& ButtonLabels)
	{
		FModalRequest Request;
		uint32 Serial = 0;
		uint32 WindowSerial = 0;
		{
			FScopeLock Lock(&Shared().CS);
			if (!Shared().bRequestPending)
			{
				return;
			}
			Shared().bRequestPending = false;
			Request = Shared().Request;
			Serial = Shared().RequestSerial;
			WindowSerial = Shared().ModalWindowSerial;
		}

		FModalOutcome Outcome;
		Outcome.Title = Title;
		Outcome.Buttons = ButtonLabels;
		Outcome.WindowSerial = WindowSerial;

		if (Request.bClose)
		{
			// Same as the window's X: the dialog returns its cancel/default outcome.
			Window->RequestDestroyWindow();
			Outcome.bActed = true;
			Outcome.Pressed = TEXT("<close>");
		}
		else
		{
			int32 Chosen = INDEX_NONE;
			if (Request.ButtonIndex != INDEX_NONE)
			{
				Chosen = ButtonLabels.IsValidIndex(Request.ButtonIndex) ? Request.ButtonIndex : INDEX_NONE;
			}
			else
			{
				const FString Wanted = Request.Button.TrimStartAndEnd();
				for (int32 Index = 0; Index < ButtonLabels.Num(); ++Index)
				{
					if (ButtonLabels[Index].Equals(Wanted, ESearchCase::IgnoreCase))
					{
						Chosen = Index;
						break;
					}
				}
			}

			const TSharedPtr<SButton> Button =
				ScannedButtons.IsValidIndex(Chosen) ? ScannedButtons[Chosen].Pin() : TSharedPtr<SButton>();
			if (!Button.IsValid())
			{
				Outcome.Error = Request.ButtonIndex != INDEX_NONE
					? FString::Printf(TEXT("button_index %d is out of range for this dialog"), Request.ButtonIndex)
					: FString::Printf(TEXT("the dialog has no button labelled '%s'"), *Request.Button);
			}
			else if (!Button->IsEnabled())
			{
				Outcome.Error = FString::Printf(TEXT("the button '%s' is disabled"), *ButtonLabels[Chosen]);
			}
			else
			{
#if !UE_BUILD_SHIPPING
				Outcome.Pressed = ButtonLabels[Chosen];
				Outcome.bActed = true;
				// Runs the button's OnClicked delegate — the dialog records the choice
				// and requests its own window's destruction, exactly as for a real click.
				Button->SimulateClick();
#else
				Outcome.Error = TEXT("button presses are unavailable in this build; use close:true");
#endif
			}
		}

		FScopeLock Lock(&Shared().CS);
		Shared().Outcome = MoveTemp(Outcome);
		Shared().DoneSerial = Serial;
	}

	void OnModalLoopTick(float /*DeltaTime*/)
	{
		if (!FSlateApplication::IsInitialized())
		{
			return;
		}
		const TSharedPtr<SWindow> Window = FSlateApplication::Get().GetActiveModalWindow();
		if (!Window.IsValid())
		{
			return;
		}

		const double Now = FPlatformTime::Seconds();
		const bool bNewWindow = ScannedWindow.Pin() != Window;

		// Re-read the dialog when it changes, and a couple of times a second while it
		// stays up (its content can change, e.g. a button becoming enabled).
		if (bNewWindow || Now - LastScanSeconds > 0.5)
		{
			ScannedWindow = Window;
			LastScanSeconds = Now;

			const FString Title = Window->GetTitle().ToString();
			TArray<FString> Texts;
			TArray<FString> ButtonLabels;
			TArray<TWeakPtr<SButton>> Buttons;
			int32 Visited = 0;
			ScanDialog(Window.ToSharedRef(), 0, Visited, Texts, ButtonLabels, Buttons);
			ScannedButtons = MoveTemp(Buttons);

			// The title bar's own text block repeats the title — drop it from the body.
			Texts.RemoveAll([&Title](const FString& Text) { return Text == Title; });
			FString Body = FString::Join(Texts, TEXT("\n"));
			if (Body.Len() > MaxModalTextChars)
			{
				Body = Body.Left(MaxModalTextChars) + TEXT("…");
			}

			FScopeLock Lock(&Shared().CS);
			if (bNewWindow || Shared().ModalSinceSeconds == 0.0 || Now - Shared().LastModalTickSeconds > 1.0)
			{
				Shared().ModalSinceSeconds = Now;
			}
			if (bNewWindow)
			{
				// A different dialog than the one last seen (a follow-up, or the parent
				// dialog a nested one returned to) — editor_modal_dismiss keys on this.
				++Shared().ModalWindowSerial;
			}
			Shared().ModalTitle = Title;
			Shared().ModalText = MoveTemp(Body);
			Shared().ModalButtons = MoveTemp(ButtonLabels);
			Shared().LastModalTickSeconds = Now;
		}
		else
		{
			FScopeLock Lock(&Shared().CS);
			Shared().LastModalTickSeconds = Now;
		}

		FString Title;
		TArray<FString> ButtonLabels;
		{
			FScopeLock Lock(&Shared().CS);
			Title = Shared().ModalTitle;
			ButtonLabels = Shared().ModalButtons;
		}
		ServiceDismissRequest(Window, Title, ButtonLabels);
	}

	// ── Editor map cache ────────────────────────────────────────────────────

	FString ComputeEditorMapPackage()
	{
		// Walk the contexts directly: UEditorEngine::GetEditorWorldContext asserts
		// when no editor world context exists yet (early boot).
		if (!GEngine)
		{
			return FString();
		}
		for (const FWorldContext& Context : GEngine->GetWorldContexts())
		{
			if (Context.WorldType == EWorldType::Editor && Context.World())
			{
				const UPackage* Package = Context.World()->GetOutermost();
				return Package ? Package->GetName() : FString();
			}
		}
		return FString();
	}

	bool RefreshEditorMapCache(float /*DeltaTime*/)
	{
		const FString Current = ComputeEditorMapPackage();
		FScopeLock Lock(&Shared().CS);
		Shared().EditorMap = Current;
		return true; // keep ticking
	}

	// ── Unattended PIE start ────────────────────────────────────────────────

	void RestoreUnattendedScriptFlag()
	{
		if (bUnattendedPieActive)
		{
			GIsRunningUnattendedScript = bSavedUnattendedScript;
			bUnattendedPieActive = false;
		}
	}

	void OnBeginPie(const bool /*bIsSimulating*/)
	{
		// Only for a session an MCP pie_start requested moments ago — never for one
		// the user starts by hand later.
		const bool bFresh = bUnattendedPieArmed && (FPlatformTime::Seconds() - UnattendedPieArmedAt) < 30.0;
		bUnattendedPieArmed = false;
		if (!bFresh || bUnattendedPieActive)
		{
			return;
		}
		bSavedUnattendedScript = GIsRunningUnattendedScript;
		GIsRunningUnattendedScript = true;
		bUnattendedPieActive = true;

		// Backstop: StartPlayInEditorSession is synchronous within this engine tick,
		// so the top of the next tick is always after it — whatever path it took.
		FTSTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateLambda(
			[](float) -> bool { RestoreUnattendedScriptFlag(); return false; }), 0.0f);
	}

	void OnPieStartSettled(const bool /*bIsSimulating*/)
	{
		RestoreUnattendedScriptFlag();
	}

	void OnEndPie(const bool /*bIsSimulating*/)
	{
		RestoreUnattendedScriptFlag();
		// The session the record describes is over, however it ended. (pie_stop reads
		// the record into its own result before requesting the end.)
		bHasPieMapRecord = false;
		PieMapRecord = MCPEditorState::FPieMapRecord();
	}

	void OnCancelPie()
	{
		bUnattendedPieArmed = false;
		RestoreUnattendedScriptFlag();
	}
}

namespace MCPEditorState
{
	void Startup(bool bEditorInteractive)
	{
		if (!ModalTickHandle.IsValid() && FSlateApplication::IsInitialized())
		{
			ModalTickHandle = FSlateApplication::Get().GetOnModalLoopTickEvent().AddStatic(&OnModalLoopTick);
		}
		if (!BeginPieHandle.IsValid())
		{
			BeginPieHandle = FEditorDelegates::BeginPIE.AddStatic(&OnBeginPie);
			PostPieStartedHandle = FEditorDelegates::PostPIEStarted.AddStatic(&OnPieStartSettled);
			EndPieHandle = FEditorDelegates::EndPIE.AddStatic(&OnEndPie);
			CancelPieHandle = FEditorDelegates::CancelPIE.AddStatic(&OnCancelPie);
		}
		if (bEditorInteractive && !MapRefreshHandle.IsValid())
		{
			RefreshEditorMapCache(0.0f);
			MapRefreshHandle = FTSTicker::GetCoreTicker().AddTicker(
				FTickerDelegate::CreateStatic(&RefreshEditorMapCache), 0.5f);
		}
		// Unattended mode: the CPU-throttle opt-out and the per-frame throttle / frame-rate
		// snapshot mcp_status reports (MCPUnattended.h).
		MCPUnattended::Startup(bEditorInteractive);
	}

	void Shutdown()
	{
		if (ModalTickHandle.IsValid())
		{
			if (FSlateApplication::IsInitialized())
			{
				FSlateApplication::Get().GetOnModalLoopTickEvent().Remove(ModalTickHandle);
			}
			ModalTickHandle.Reset();
		}
		if (BeginPieHandle.IsValid())
		{
			FEditorDelegates::BeginPIE.Remove(BeginPieHandle);
			FEditorDelegates::PostPIEStarted.Remove(PostPieStartedHandle);
			FEditorDelegates::EndPIE.Remove(EndPieHandle);
			FEditorDelegates::CancelPIE.Remove(CancelPieHandle);
			BeginPieHandle.Reset();
			PostPieStartedHandle.Reset();
			EndPieHandle.Reset();
			CancelPieHandle.Reset();
		}
		if (MapRefreshHandle.IsValid())
		{
			FTSTicker::GetCoreTicker().RemoveTicker(MapRefreshHandle);
			MapRefreshHandle.Reset();
		}
		MCPUnattended::Shutdown();
		MCPPieWindowSize::Shutdown();
		RestoreUnattendedScriptFlag();
		ScannedWindow.Reset();
		ScannedButtons.Reset();
	}

	bool IsModalDialogBlocking(double MaxAgeSeconds)
	{
		FScopeLock Lock(&Shared().CS);
		return Shared().LastModalTickSeconds > 0.0 &&
			(FPlatformTime::Seconds() - Shared().LastModalTickSeconds) <= MaxAgeSeconds;
	}

	TSharedRef<FJsonObject> DescribeModalDialog()
	{
		TSharedRef<FJsonObject> Obj = MakeShared<FJsonObject>();
		FScopeLock Lock(&Shared().CS);
		const double Now = FPlatformTime::Seconds();
		const bool bActive = Shared().LastModalTickSeconds > 0.0 && (Now - Shared().LastModalTickSeconds) <= 0.75;
		Obj->SetBoolField(TEXT("active"), bActive);
		if (bActive)
		{
			Obj->SetStringField(TEXT("title"), Shared().ModalTitle);
			Obj->SetStringField(TEXT("text"), Shared().ModalText);
			TArray<TSharedPtr<FJsonValue>> Buttons;
			for (const FString& Label : Shared().ModalButtons)
			{
				Buttons.Add(MakeShared<FJsonValueString>(Label));
			}
			Obj->SetArrayField(TEXT("buttons"), Buttons);
			Obj->SetNumberField(TEXT("blocked_for_ms"),
				FMath::RoundToDouble((Now - Shared().ModalSinceSeconds) * 1000.0));
		}
		return Obj;
	}

	void AppendStatus(const TSharedRef<FJsonObject>& Result)
	{
		Result->SetNumberField(TEXT("protocol"), PluginProtocol);
		Result->SetNumberField(TEXT("pid"), static_cast<double>(FPlatformProcess::GetCurrentProcessId()));
		{
			FScopeLock Lock(&Shared().CS);
			Result->SetStringField(TEXT("editor_map"), Shared().EditorMap);
		}
		Result->SetObjectField(TEXT("modal_dialog"), DescribeModalDialog());

		// What the game thread is running for the bridge right now. `abandoned:true`
		// means its caller was already answered with `timeout`: the handler is still
		// running, and every other command is refused (engine_busy) until it returns.
		FGameThreadCommand Running;
		if (GetGameThreadCommand(Running))
		{
			Result->SetObjectField(TEXT("game_thread_command"), DescribeGameThreadCommand(Running));
			Result->SetBoolField(TEXT("python_in_flight"), Running.bIsPython);
		}
		else
		{
			Result->SetField(TEXT("game_thread_command"), MakeShared<FJsonValueNull>());
			Result->SetBoolField(TEXT("python_in_flight"), false);
		}
		// unattended {enabled, source, throttle, frame_rate} — a per-frame snapshot (protocol 6).
		MCPUnattended::AppendStatus(Result);
	}

	void BeginGameThreadCommand(const FString& Command, bool bIsPython)
	{
		FScopeLock Lock(&Shared().CS);
		Shared().bCommandRunning = true;
		Shared().bCommandAbandoned = false;
		Shared().bCommandIsPython = bIsPython;
		Shared().CommandName = Command;
		Shared().CommandStartSeconds = FPlatformTime::Seconds();
	}

	void EndGameThreadCommand()
	{
		bool bWasAbandoned = false;
		FString Name;
		double RanSeconds = 0.0;
		{
			FScopeLock Lock(&Shared().CS);
			bWasAbandoned = Shared().bCommandAbandoned;
			Name = Shared().CommandName;
			RanSeconds = FPlatformTime::Seconds() - Shared().CommandStartSeconds;
			Shared().bCommandRunning = false;
			Shared().bCommandAbandoned = false;
			Shared().bCommandIsPython = false;
			Shared().CommandName.Reset();
		}
		if (bWasAbandoned)
		{
			UE_LOG(LogUnrealMCP, Warning,
				TEXT("MCPBridge: '%s' returned after %.1fs — its caller had already been answered with a timeout, so the result was discarded. The bridge accepts commands again."),
				*Name, RanSeconds);
		}
	}

	void MarkGameThreadCommandAbandoned()
	{
		FScopeLock Lock(&Shared().CS);
		if (Shared().bCommandRunning)
		{
			Shared().bCommandAbandoned = true;
		}
	}

	bool GetGameThreadCommand(FGameThreadCommand& Out)
	{
		FScopeLock Lock(&Shared().CS);
		if (!Shared().bCommandRunning)
		{
			return false;
		}
		Out.Command = Shared().CommandName;
		Out.RunningSeconds = FPlatformTime::Seconds() - Shared().CommandStartSeconds;
		Out.bAbandoned = Shared().bCommandAbandoned;
		Out.bIsPython = Shared().bCommandIsPython;
		return true;
	}

	TSharedRef<FJsonObject> DescribeGameThreadCommand(const FGameThreadCommand& Command)
	{
		TSharedRef<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetStringField(TEXT("command"), Command.Command);
		Obj->SetNumberField(TEXT("running_for_ms"), FMath::RoundToDouble(Command.RunningSeconds * 1000.0));
		Obj->SetBoolField(TEXT("abandoned"), Command.bAbandoned);
		Obj->SetBoolField(TEXT("python"), Command.bIsPython);
		return Obj;
	}

	TSharedPtr<FJsonObject> DismissModalDialog(const TSharedPtr<FJsonObject>& Params, double TimeoutSeconds)
	{
		FModalRequest Request;
		int32 Selectors = 0;
		if (Params.IsValid())
		{
			if (Params->TryGetStringField(TEXT("button"), Request.Button) && !Request.Button.IsEmpty())
			{
				++Selectors;
			}
			double IndexValue = 0.0;
			if (Params->TryGetNumberField(TEXT("button_index"), IndexValue))
			{
				Request.ButtonIndex = static_cast<int32>(IndexValue);
				++Selectors;
			}
			if (Params->TryGetBoolField(TEXT("close"), Request.bClose) && Request.bClose)
			{
				++Selectors;
			}
		}
		if (Selectors != 1 || (Request.ButtonIndex != INDEX_NONE && Request.ButtonIndex < 0))
		{
			return FMCPCommonUtils::CreateErrorResponse(
				TEXT("editor_modal_dismiss: pass exactly one of button, button_index, close:true"),
				EMCPErrorCode::InvalidArgument,
				TEXT("`button` is the label of the button to press (case-insensitive), `button_index` its 0-based position in mcp_status result.modal_dialog.buttons, `close:true` closes the window like its X."));
		}

		if (!IsModalDialogBlocking())
		{
			TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
			Result->SetBoolField(TEXT("dismissed"), false);
			Result->SetStringField(TEXT("message"), TEXT("No modal dialog is blocking the editor."));
			Result->SetObjectField(TEXT("modal_dialog"), DescribeModalDialog());
			return Result;
		}

		uint32 Serial = 0;
		{
			FScopeLock Lock(&Shared().CS);
			Shared().Request = Request;
			Serial = ++Shared().RequestSerial;
			Shared().bRequestPending = true;
		}

		// The modal loop iterates at up to 60 Hz; it services the request on its next pass.
		const double Deadline = FPlatformTime::Seconds() + TimeoutSeconds;
		FModalOutcome Outcome;
		bool bServiced = false;
		while (FPlatformTime::Seconds() < Deadline)
		{
			{
				FScopeLock Lock(&Shared().CS);
				if (Shared().DoneSerial == Serial)
				{
					Outcome = Shared().Outcome;
					bServiced = true;
					break;
				}
			}
			FPlatformProcess::Sleep(0.02f);
		}

		if (!bServiced)
		{
			FScopeLock Lock(&Shared().CS);
			if (Shared().RequestSerial == Serial)
			{
				Shared().bRequestPending = false; // withdraw it: never act on a stale request later
			}
			return FMCPCommonUtils::CreateErrorResponse(
				TEXT("editor_modal_dismiss: the dialog closed, or its modal loop stopped running, before the request was serviced"),
				EMCPErrorCode::Timeout,
				TEXT("Nothing was pressed. Call mcp_status and check result.modal_dialog — the dialog may already be gone."));
		}

		if (!Outcome.bActed)
		{
			TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("editor_modal_dismiss: %s (dialog '%s')"), *Outcome.Error, *Outcome.Title),
				EMCPErrorCode::InvalidArgument,
				TEXT("Nothing was pressed. `buttons` lists this dialog's button labels; pass one as `button`, or `close:true` to close the window."));
			TArray<TSharedPtr<FJsonValue>> Buttons;
			for (const FString& Label : Outcome.Buttons)
			{
				Buttons.Add(MakeShared<FJsonValueString>(Label));
			}
			Err->SetArrayField(TEXT("buttons"), Buttons);
			Err->SetStringField(TEXT("title"), Outcome.Title);
			return Err;
		}

		// Wait for the press to be PROCESSED before describing the editor, so the reply
		// never reports the dialog it just closed as still up. The press only requests
		// the window's destruction; the dialog's modal loop runs another iteration or
		// two before it exits (SlateApplication.cpp, AddModalWindow:
		// `while (InSlateWindow == GetActiveModalWindow())`). Three ways this settles:
		//   - the loop stops iterating      → the dialog is gone (no modal tick for SettleQuiet);
		//   - the loop runs for another window (a follow-up dialog, or the parent of a
		//     nested one)                   → ModalWindowSerial changes;
		//   - the same window keeps ticking → the press did not close it (MaxSettle).
		const double SettleQuietSeconds = 0.20; // 12 missed iterations of the 60 Hz modal loop
		const double MaxSettleSeconds = 1.5;
		const double ActedAt = FPlatformTime::Seconds();
		bool bClosed = false;
		bool bOtherDialog = false;
		for (;;)
		{
			double LastTick = 0.0;
			uint32 WindowSerial = 0;
			{
				FScopeLock Lock(&Shared().CS);
				LastTick = Shared().LastModalTickSeconds;
				WindowSerial = Shared().ModalWindowSerial;
			}
			const double Now = FPlatformTime::Seconds();
			if (WindowSerial != Outcome.WindowSerial)
			{
				bOtherDialog = true;
				break;
			}
			if (Now - FMath::Max(LastTick, ActedAt) >= SettleQuietSeconds)
			{
				bClosed = true;
				break;
			}
			if (Now - ActedAt >= MaxSettleSeconds)
			{
				break;
			}
			FPlatformProcess::Sleep(0.02f);
		}

		if (bClosed)
		{
			// The loop has stopped: mark the modal state inactive now instead of letting
			// the 0.75 s freshness window in DescribeModalDialog / IsModalDialogBlocking
			// keep calling a closed dialog "active". Only if no other modal started meanwhile.
			FScopeLock Lock(&Shared().CS);
			if (Shared().ModalWindowSerial == Outcome.WindowSerial &&
				FPlatformTime::Seconds() - Shared().LastModalTickSeconds >= SettleQuietSeconds)
			{
				Shared().LastModalTickSeconds = 0.0;
				Shared().ModalSinceSeconds = 0.0;
			}
		}

		TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
		// `dismissed` = the dialog that was acted on is gone (closed, or replaced by another).
		Result->SetBoolField(TEXT("dismissed"), bClosed || bOtherDialog);
		Result->SetStringField(TEXT("title"), Outcome.Title);
		Result->SetStringField(TEXT("pressed"), Outcome.Pressed);
		Result->SetBoolField(TEXT("followup_dialog"), bOtherDialog);
		if (bOtherDialog)
		{
			Result->SetStringField(TEXT("message"),
				TEXT("The dialog was dismissed and ANOTHER modal dialog is now blocking the editor — `modal_dialog` describes it."));
		}
		else if (!bClosed)
		{
			Result->SetStringField(TEXT("message"),
				TEXT("The button was pressed but the dialog is still open (it did not close on that button) — `modal_dialog` describes it."));
		}
		Result->SetObjectField(TEXT("modal_dialog"), DescribeModalDialog());
		return Result;
	}

	FString GetEditorMapPackage()
	{
		return ComputeEditorMapPackage();
	}

	void RecordPieStartMap(const FPieMapRecord& Record)
	{
		PieMapRecord = Record;
		bHasPieMapRecord = true;
	}

	bool GetPieStartMap(FPieMapRecord& Out)
	{
		if (!bHasPieMapRecord)
		{
			return false;
		}
		Out = PieMapRecord;
		return true;
	}

	void ClearPieStartMap()
	{
		bHasPieMapRecord = false;
		PieMapRecord = FPieMapRecord();
	}

	void ReportCaptureFailure(const FString& FilePath, const FString& Message, const FString& Hint)
	{
		FScopeLock Lock(&Shared().CS);
		// Bounded: a failure nobody consumed (the caller gave up) must not accumulate.
		if (Shared().CaptureFailures.Num() > 64)
		{
			Shared().CaptureFailures.Reset();
		}
		Shared().CaptureFailures.Add(FilePath, TPair<FString, FString>(Message, Hint));
	}

	bool ConsumeCaptureFailure(const FString& FilePath, FString& OutMessage, FString& OutHint)
	{
		FScopeLock Lock(&Shared().CS);
		TPair<FString, FString> Found;
		if (!Shared().CaptureFailures.RemoveAndCopyValue(FilePath, Found))
		{
			return false;
		}
		OutMessage = MoveTemp(Found.Key);
		OutHint = MoveTemp(Found.Value);
		return true;
	}

	void ReportCaptureDetails(const FString& FilePath, const TSharedPtr<FJsonObject>& Details)
	{
		FScopeLock Lock(&Shared().CS);
		// Bounded, like the failures: details nobody consumed must not accumulate.
		if (Shared().CaptureDetails.Num() > 64)
		{
			Shared().CaptureDetails.Reset();
		}
		Shared().CaptureDetails.Add(FilePath, Details);
	}

	TSharedPtr<FJsonObject> ConsumeCaptureDetails(const FString& FilePath)
	{
		FScopeLock Lock(&Shared().CS);
		TSharedPtr<FJsonObject> Found;
		Shared().CaptureDetails.RemoveAndCopyValue(FilePath, Found);
		return Found;
	}

	void CollectErroredBlueprints(TArray<TSharedPtr<FJsonValue>>& OutBlueprints)
	{
		for (TObjectIterator<UBlueprint> It; It; ++It)
		{
			const UBlueprint* Blueprint = *It;
			if (!IsValid(Blueprint) || Blueprint->Status != BS_Error)
			{
				continue;
			}
			// Skip compiler scratch copies and anything not backed by a real package.
			const UPackage* Package = Blueprint->GetOutermost();
			if (!Package || Package == GetTransientPackage() || Blueprint->HasAnyFlags(RF_Transient))
			{
				continue;
			}
			TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
			Entry->SetStringField(TEXT("name"), Blueprint->GetName());
			Entry->SetStringField(TEXT("path"), Blueprint->GetPathName());
			OutBlueprints.Add(MakeShared<FJsonValueObject>(Entry));
		}
	}

	void ArmUnattendedPieStart()
	{
		bUnattendedPieArmed = true;
		UnattendedPieArmedAt = FPlatformTime::Seconds();
	}
}
