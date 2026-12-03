// pie_start window size (GAP-131) — see MCPPieWindowSize.h.
//
// Engine references (UE 5.7 source), read before writing this file:
//   - Editor/UnrealEd/Classes/Settings/LevelEditorPlaySettings.h:316-330 NewWindowWidth /
//     NewWindowHeight ("0 = use the desktop's screen resolution", ClampMin 0), NewWindowPosition,
//     CenterNewWindow (all public, config); :569-575 LastSize, MultipleInstancePositions
//     (public, config).
//   - Editor/UnrealEd/Public/PlayInEditorDataTypes.h:161-162 FRequestPlaySessionParams::
//     EditorPlaySettings ("nullptr means use the CDO"); PlayLevel.cpp:977-992 RequestPlaySession
//     duplicates whatever it is given (MCPPieNetMode.cpp carries the same reference).
//   - Editor/UnrealEd/Private/PlayLevel.cpp:3598-3682 GetWindowSizeAndPositionForInstanceIndex —
//     the PRIMARY PIE instance's window size is the SESSION settings' NewWindowWidth/Height (a
//     non-positive side = 75% of the primary work area); further clients use ClientWindowWidth/
//     Height. :3307-3340 GeneratePIEViewportWindow calls it for every new PIE window (also when
//     a CustomPIEWindow is supplied) and creates its own window with ClientSize(WindowSize) and
//     AdjustInitialSizeAndPositionForDPIScale(false) — the size is client-area pixels.
//   - PlayLevelNewProcess.cpp:265-300 — a separate-process primary client also takes
//     NewWindowWidth/Height from the session settings.
//   - PlayLevel.cpp:625-660 EndPlayMap — writes the session's cached window info back into the
//     Play settings CDO (MultipleInstancePositions[i]; for the primary client LastSize and, when
//     !CenterNewWindow and the size is positive, NewWindowPosition / NewWindowWidth /
//     NewWindowHeight), then PostEditChange + SaveConfig. THIS is why a sized session needs a
//     restore: without one, every later PIE would open at the requested size.
//   - PlayLevel.cpp:663 EndPlayMap → CancelRequestPlaySession (after that write-back); :1010-1015
//     CancelRequestPlaySession broadcasts FEditorDelegates::CancelPIE — also on every start that
//     is called off (:1182 map save cancelled, :2634 PIE authorizer, :2676 Blueprint-error
//     dialog). :700 the last line of EndPlayMap broadcasts FEditorDelegates::ShutdownPIE.
//   - Editor/UnrealEd/Public/Editor.h:249-263 FEditorDelegates::EndPIE / ShutdownPIE / CancelPIE.
//   - Editor/UnrealEd/Classes/Editor/EditorEngine.h:1808 IsPlaySessionInProgress (playing OR queued).

#include "Commands/MCPPieWindowSize.h"

#include "Commands/MCPCommonUtils.h"
#include "Editor.h"
#include "Editor/EditorEngine.h"
#include "Settings/LevelEditorPlaySettings.h"
#include "UObject/Package.h"
#include "UObject/UObjectGlobals.h"

// A named namespace, not an anonymous one: in a unity build this file shares a translation
// unit with others that have anonymous-namespace helpers.
namespace MCPPieWindowSize::Detail
{
	/** The persistent Play-settings fields EndPlayMap writes back (PlayLevel.cpp:625-660). */
	struct FSnapshot
	{
		int32 NewWindowWidth = 0;
		int32 NewWindowHeight = 0;
		FIntPoint NewWindowPosition = FIntPoint::NoneValue;
		FIntPoint LastSize = FIntPoint::ZeroValue;
		TArray<FIntPoint> MultipleInstancePositions;
	};

	// Game thread only.
	static TOptional<FSnapshot> Pending;
	static FDelegateHandle CancelPieHandle;
	static FDelegateHandle ShutdownPieHandle;

	static FSnapshot Take(const ULevelEditorPlaySettings& Settings)
	{
		FSnapshot S;
		S.NewWindowWidth = Settings.NewWindowWidth;
		S.NewWindowHeight = Settings.NewWindowHeight;
		S.NewWindowPosition = Settings.NewWindowPosition;
		S.LastSize = Settings.LastSize;
		S.MultipleInstancePositions = Settings.MultipleInstancePositions;
		return S;
	}

	/** Put the pending snapshot back into the CDO and save it, as EndPlayMap saves its own write. */
	static void Restore()
	{
		if (!Pending.IsSet())
		{
			return;
		}
		const FSnapshot S = Pending.GetValue();
		Pending.Reset();

		ULevelEditorPlaySettings* Settings = GetMutableDefault<ULevelEditorPlaySettings>();
		if (!Settings)
		{
			return;
		}
		const bool bChanged =
			Settings->NewWindowWidth != S.NewWindowWidth ||
			Settings->NewWindowHeight != S.NewWindowHeight ||
			Settings->NewWindowPosition != S.NewWindowPosition ||
			Settings->LastSize != S.LastSize ||
			Settings->MultipleInstancePositions != S.MultipleInstancePositions;
		if (!bChanged)
		{
			return;
		}
		Settings->NewWindowWidth = S.NewWindowWidth;
		Settings->NewWindowHeight = S.NewWindowHeight;
		Settings->NewWindowPosition = S.NewWindowPosition;
		Settings->LastSize = S.LastSize;
		Settings->MultipleInstancePositions = S.MultipleInstancePositions;
		Settings->PostEditChange();
		Settings->SaveConfig();
		UE_LOG(LogUnrealMCP, Display,
			TEXT("pie_start window size: Play settings new-window size restored to %d x %d after the sized session"),
			S.NewWindowWidth, S.NewWindowHeight);
	}

	static void OnCancelPie()
	{
		// Fired after EndPlayMap's write-back (PlayLevel.cpp:663), or for a start that was called off.
		Restore();
	}

	static void OnShutdownPie(const bool /*bIsSimulating*/)
	{
		// The last line of EndPlayMap (PlayLevel.cpp:700); a no-op when CancelPIE already restored.
		Restore();
	}

	static void BindOnce()
	{
		if (!CancelPieHandle.IsValid())
		{
			CancelPieHandle = FEditorDelegates::CancelPIE.AddStatic(&OnCancelPie);
		}
		if (!ShutdownPieHandle.IsValid())
		{
			ShutdownPieHandle = FEditorDelegates::ShutdownPIE.AddStatic(&OnShutdownPie);
		}
	}

	/** Strict integer side in [MinSide, MaxSide]; false when absent-but-required, non-numeric or out of range. */
	static bool ReadSide(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field, int32& Out)
	{
		double Value = 0.0;
		if (!Params->TryGetNumberField(Field, Value) ||
			Value != FMath::RoundToDouble(Value) || Value < MinSide || Value > MaxSide)
		{
			return false;
		}
		Out = static_cast<int32>(Value);
		return true;
	}
}

namespace MCPPieWindowSize
{
	TSharedPtr<FJsonObject> Parse(const TSharedPtr<FJsonObject>& Params, bool bInViewport, FRequest& Out)
	{
		Out = FRequest();
		if (!Params.IsValid())
		{
			return nullptr;
		}
		const bool bHasWidth = Params->HasField(TEXT("window_width"));
		const bool bHasHeight = Params->HasField(TEXT("window_height"));
		if (!bHasWidth && !bHasHeight)
		{
			return nullptr;
		}
		if (bHasWidth != bHasHeight)
		{
			return FMCPCommonUtils::CreateErrorResponse(
				TEXT("window_width and window_height go together"),
				EMCPErrorCode::InvalidArgument,
				TEXT("Pass both window_width and window_height (the PIE window's client-area size in pixels), or neither to use the Play settings' new-window size. Nothing was started."));
		}
		int32 Width = 0;
		int32 Height = 0;
		if (!Detail::ReadSide(Params, TEXT("window_width"), Width) || !Detail::ReadSide(Params, TEXT("window_height"), Height))
		{
			return FMCPCommonUtils::CreateErrorResponse(
				TEXT("Invalid window_width / window_height"),
				EMCPErrorCode::InvalidArgument,
				FString::Printf(TEXT("window_width and window_height are integers from %d to %d: the PIE window's client-area size in pixels. Nothing was started."), MinSide, MaxSide));
		}
		if (bInViewport)
		{
			return FMCPCommonUtils::CreateErrorResponse(
				TEXT("window_width / window_height cannot be combined with in_viewport"),
				EMCPErrorCode::InvalidArgument,
				TEXT("In-viewport PIE plays inside the level-editor viewport, which has no window of its own to size. Drop in_viewport to play in a new window of the requested size, or drop the size. Nothing was started."));
		}
		Out.Size = FIntPoint(Width, Height);
		return nullptr;
	}

	void RestoreIfIdle()
	{
		if (Detail::Pending.IsSet() && !(GEditor && GEditor->IsPlaySessionInProgress()))
		{
			Detail::Restore();
		}
	}

	ULevelEditorPlaySettings* ApplyToSessionSettings(ULevelEditorPlaySettings* SessionSettings, const FRequest& Request)
	{
		// A sized request whose session never reached CancelPIE / ShutdownPIE: put it back first,
		// so this session (sized or not) starts from the owner's settings.
		RestoreIfIdle();
		if (!Request.IsSet())
		{
			return SessionSettings;
		}

		ULevelEditorPlaySettings* Settings = SessionSettings;
		if (!Settings)
		{
			// The same copy the engine makes of the CDO in RequestPlaySession (PlayLevel.cpp:989-991).
			// Not GC-rooted: it is handed to RequestPlaySession in the same tick, which copies it
			// again and keeps that copy alive.
			FObjectDuplicationParameters DuplicationParams(GetMutableDefault<ULevelEditorPlaySettings>(), GetTransientPackage());
			Settings = CastChecked<ULevelEditorPlaySettings>(StaticDuplicateObjectEx(DuplicationParams));
		}
		Settings->NewWindowWidth = Request.Size->X;
		Settings->NewWindowHeight = Request.Size->Y;

		// EndPlayMap will write this session's window back into the CDO and save it: snapshot the
		// owner's values now, put them back when the session is over.
		Detail::Pending = Detail::Take(*GetDefault<ULevelEditorPlaySettings>());
		Detail::BindOnce();
		return Settings;
	}

	void AppendStartResult(const TSharedPtr<FJsonObject>& Result, const FRequest& Request, bool bInViewport)
	{
		if (bInViewport)
		{
			Result->SetStringField(TEXT("window_size_source"), TEXT("level_viewport"));
			return;
		}
		const ULevelEditorPlaySettings* Cdo = GetDefault<ULevelEditorPlaySettings>();
		const FIntPoint Size = Request.IsSet() ? Request.Size.GetValue() : FIntPoint(Cdo->NewWindowWidth, Cdo->NewWindowHeight);
		TSharedPtr<FJsonObject> SizeObj = MakeShared<FJsonObject>();
		SizeObj->SetNumberField(TEXT("width"), Size.X);
		SizeObj->SetNumberField(TEXT("height"), Size.Y);
		Result->SetObjectField(TEXT("window_size"), SizeObj);
		Result->SetStringField(TEXT("window_size_source"), Request.IsSet() ? TEXT("request") : TEXT("editor_settings"));
		if (Request.IsSet())
		{
			Result->SetStringField(TEXT("window_size_note"),
				TEXT("The size applies to this session's first PIE window only (client area, pixels; further clients keep the Play settings' client-window size) and only when PIE opens a new window (not in_viewport). The Play settings are not changed: the window size and position the engine saves when PIE ends are put back once this session is over. Verify with pie_get_state pie_window: client_size is this client area (= the request unless the window was clamped to the work area); viewport_size is the rendered size (the engine lays the title bar out at its measured height, not the 34 px it assumes when sizing, so the viewport can be a few pixels taller — 2 px in the UE 5.7 editor style); os_client_size is the whole window (UE draws its own border and title bar)."));
		}
		else if (Size.X <= 0 || Size.Y <= 0)
		{
			Result->SetStringField(TEXT("window_size_note"),
				TEXT("The Play settings' new-window size is 0 (auto): the engine opens the window at 75% of the primary work area."));
		}
	}

	void Shutdown()
	{
		if (Detail::CancelPieHandle.IsValid())
		{
			FEditorDelegates::CancelPIE.Remove(Detail::CancelPieHandle);
			Detail::CancelPieHandle.Reset();
		}
		if (Detail::ShutdownPieHandle.IsValid())
		{
			FEditorDelegates::ShutdownPIE.Remove(Detail::ShutdownPieHandle);
			Detail::ShutdownPieHandle.Reset();
		}
	}
}
