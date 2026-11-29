// pie_capture_from_pose — the deferred half: the capture in flight, run once per engine
// frame from the core ticker until the pose is verified and the image written, or the
// capture fails. Satellite of MCPAutomationCommands_PoseCapture.cpp, whose header carries
// the design notes, the render paths and the engine facts (file:line) this relies on;
// declared in MCPPoseCapture_Internal.h. The offscreen render is in
// MCPPoseCapture_Offscreen.cpp, the rig in MCPPoseCapture_Rig.cpp.

#include "MCPPoseCapture_Internal.h"
#include "MCPEditorState.h"
#include "MCPUnattended.h"

#include "Camera/CameraActor.h"
#include "Camera/PlayerCameraManager.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "Engine/LocalPlayer.h"
#include "Engine/World.h"
#include "GameFramework/PlayerController.h"
#include "HAL/PlatformFileManager.h"
#include "HAL/PlatformTime.h"
#include "RenderingThread.h"
#include "Settings/LevelEditorPlaySettings.h"
#include "Widgets/SWindow.h"

namespace MCPPoseCapture
{
	FViewportState ReadViewportState()
	{
		FViewportState State;
		if (GEngine && GEngine->GameViewport)
		{
			State.bHasViewport = true;
			FVector2D Size(0.0, 0.0);
			GEngine->GameViewport->GetViewportSize(Size);
			State.Size = FIntPoint(FMath::RoundToInt32(Size.X), FMath::RoundToInt32(Size.Y));
			const TSharedPtr<SWindow> Window = GEngine->GameViewport->GetWindow();
			State.bMinimized = Window.IsValid() && Window->IsWindowMinimized();
		}
		State.bUsable = State.bHasViewport && !State.bMinimized &&
			State.Size.X >= MinUsableViewportPixels && State.Size.Y >= MinUsableViewportPixels;
		return State;
	}

	TSharedPtr<FJsonObject> SizeJson(const FIntPoint& Size)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetNumberField(TEXT("x"), Size.X);
		Obj->SetNumberField(TEXT("y"), Size.Y);
		return Obj;
	}

	/**
	 * The size of an offscreen render: the request; else the PIE viewport's own size while
	 * it is usable; else the last usable size it had this session (before it was
	 * minimized); else the Play settings' new-window size; else 1280 x 720.
	 */
	static FIntPoint ResolveOffscreenSize(bool bHasRequested, const FIntPoint& Requested,
		const FViewportState& Viewport, FString& OutSource)
	{
		if (bHasRequested)
		{
			OutSource = TEXT("request");
			return Requested;
		}
		if (Viewport.bUsable)
		{
			OutSource = TEXT("viewport");
			return Viewport.Size;
		}
		const FIntPoint Last = MCPUnattended::GetLastUsablePieViewportSize();
		if (Last.X >= MinUsableViewportPixels && Last.Y >= MinUsableViewportPixels)
		{
			OutSource = TEXT("last_visible_viewport");
			return Last;
		}
		const ULevelEditorPlaySettings* PlaySettings = GetDefault<ULevelEditorPlaySettings>();
		if (PlaySettings && PlaySettings->NewWindowWidth >= MinUsableViewportPixels &&
			PlaySettings->NewWindowHeight >= MinUsableViewportPixels)
		{
			OutSource = TEXT("play_settings");
			return FIntPoint(
				FMath::Min(PlaySettings->NewWindowWidth, MaxOffscreenPixels),
				FMath::Min(PlaySettings->NewWindowHeight, MaxOffscreenPixels));
		}
		OutSource = TEXT("default");
		return FIntPoint(1280, 720);
	}

	/** The viewport client that draws the rig's player. */
	static UGameViewportClient* RigViewportClient(const FRig& R)
	{
		if (const APlayerController* PC = R.PC.Get())
		{
			if (const ULocalPlayer* LocalPlayer = PC->GetLocalPlayer())
			{
				if (LocalPlayer->ViewportClient)
				{
					return LocalPlayer->ViewportClient;
				}
			}
		}
		return GEngine ? GEngine->GameViewport.Get() : nullptr;
	}

	/** Start (or switch to) the offscreen path. False with OutProblem when it cannot run. */
	bool BeginOffscreen(FPendingCapture& Pending, const FRig& R, const FViewportState& Viewport, FString& OutProblem)
	{
		const FIntPoint Size = ResolveOffscreenSize(Pending.bHasRequestedSize, Pending.RequestedSize, Viewport, Pending.OffscreenSizeSource);
		TUniquePtr<FOffscreenRender> Render = MakeUnique<FOffscreenRender>();
		if (!Render->Begin(RigViewportClient(R), Size, OutProblem))
		{
			return false;
		}
		Pending.Offscreen = MoveTemp(Render);
		Pending.bOffscreen = true;
		return true;
	}

	/**
	 * The deferred half of a capture, run from the core ticker — i.e. after this
	 * engine tick's world tick AND viewport draw, so the world's rendered-view record
	 * describes the frame that was just drawn. Returns true to be called again next
	 * frame, false when the capture is over (file written or failure reported).
	 */
	bool TickPendingCapture(const TSharedRef<FPendingCapture>& Pending)
	{
		FRig& R = Rig();
		if (R.Serial != Pending->Serial)
		{
			// A newer pie_capture_from_pose took the rig over; this one must not touch it.
			Pending->Offscreen.Reset();
			MCPEditorState::ReportCaptureFailure(Pending->FullPath,
				TEXT("pie_capture_from_pose: superseded by a newer capture request before the pose was rendered. No image was written."),
				TEXT("Two captures overlapped (the first one's caller had stopped waiting). Re-issue this capture."));
			return false;
		}

		UWorld* World = R.World.Get();
		APlayerController* PC = R.PC.Get();
		ACameraActor* Cam = R.Cam.Get();
		if (!World || !PC || !Cam || !PC->PlayerCameraManager)
		{
			Pending->Offscreen.Reset();
			ReleaseRig(/*bHandViewBack=*/false);
			MCPEditorState::ReportCaptureFailure(Pending->FullPath,
				TEXT("pie_capture_from_pose: the PIE session (or its player controller) went away before the pose was captured. No image was written."),
				TEXT("PIE ended or the player controller was destroyed mid-capture. Check pie_get_state and retry."));
			return false;
		}

		const FViewportState Viewport = ReadViewportState();

		// render:auto — the window became unusable (minimized) mid-capture: carry on
		// offscreen instead of failing. (render:"window" keeps failing, as asked.)
		FString OffscreenProblem;
		if (Pending->RenderRequested == TEXT("auto") && !Pending->bOffscreen && !Viewport.bUsable &&
			Viewport.bHasViewport && !Pending->bRequireUi)
		{
			if (BeginOffscreen(*Pending, R, Viewport, OffscreenProblem))
			{
				Pending->bSwitchedToOffscreen = true;
				Pending->VerifiedFrames = 0;
			}
		}

		// What was actually drawn, from the draw's own record: the window's draw earlier in
		// this engine frame, or the offscreen draw made right here (only ITS records count).
		FRenderedView Rendered;
		bool bRendered = false;
		bool bDrawUsable = Viewport.bUsable;
		if (Pending->bOffscreen && Pending->Offscreen.IsValid())
		{
			int32 FirstRecord = 0;
			if (Pending->Offscreen->Draw(FirstRecord, OffscreenProblem))
			{
				bRendered = ReadRenderedView(World, Pending->Loc, Pending->Rot, Rendered, FirstRecord);
			}
			bDrawUsable = true; // the offscreen target is MinUsableViewportPixels or larger by construction
		}
		else
		{
			bRendered = ReadRenderedView(World, Pending->Loc, Pending->Rot, Rendered);
		}
		// The FOV the camera manager hands the renderer (a locked FOV wins over the cache).
		const double RenderedFov = PC->PlayerCameraManager->GetFOVAngle();
		const double FovError = Pending->bHasFov ? FMath::Abs(RenderedFov - Pending->Fov) : 0.0;
		const bool bPoseMatches = bRendered &&
			R.EnforcedFrames > 0 &&
			Rendered.LocationError <= LocationToleranceUnits &&
			Rendered.RotationError <= RotationToleranceDegrees &&
			FovError <= FovToleranceDegrees;
		// A frame drawn into a minimized / degenerate viewport is not a frame anyone can
		// look at: it does not count, however right its pose is.
		Pending->VerifiedFrames = (bPoseMatches && bDrawUsable) ? Pending->VerifiedFrames + 1 : 0;

		// The offscreen path also waits for OffscreenMinDraws draws, so the frame read back
		// is not the first of a fresh temporal history.
		const bool bEnoughDraws = !Pending->bOffscreen ||
			(Pending->Offscreen.IsValid() && Pending->Offscreen->GetDrawCount() >= OffscreenMinDraws);
		const bool bGaveUp = FPlatformTime::Seconds() - Pending->StartSeconds > GiveUpSeconds;
		if ((Pending->VerifiedFrames < VerifiedFramesNeeded || !bEnoughDraws) && !bGaveUp)
		{
			return true; // keep waiting for drawn frames at the pose
		}
		const bool bVerified = Pending->VerifiedFrames >= VerifiedFramesNeeded && bEnoughDraws;

		// Everything the caller is told about this capture, success or not.
		TSharedPtr<FJsonObject> Details = MakeShared<FJsonObject>();
		Details->SetObjectField(TEXT("requested_pose"), PoseJson(Pending->Loc, Pending->Rot, Pending->bHasFov, Pending->Fov));
		if (bRendered)
		{
			TSharedPtr<FJsonObject> RenderedObj = PoseJson(Rendered.Location, Rendered.Rotation, true, RenderedFov);
			if (Rendered.HorizontalFov > 0.0)
			{
				RenderedObj->SetNumberField(TEXT("horizontal_fov"), Rendered.HorizontalFov);
			}
			Details->SetObjectField(TEXT("rendered_pose"), RenderedObj);

			TSharedPtr<FJsonObject> ErrorObj = MakeShared<FJsonObject>();
			ErrorObj->SetNumberField(TEXT("location_units"), Rendered.LocationError);
			ErrorObj->SetNumberField(TEXT("rotation_degrees"), Rendered.RotationError);
			ErrorObj->SetNumberField(TEXT("fov_degrees"), FovError);
			Details->SetObjectField(TEXT("pose_error"), ErrorObj);
		}
		else
		{
			Details->SetField(TEXT("rendered_pose"), MakeShared<FJsonValueNull>());
		}
		Details->SetBoolField(TEXT("pose_verified"), bVerified);
		Details->SetNumberField(TEXT("verified_frames"), Pending->VerifiedFrames);
		Details->SetNumberField(TEXT("view_target_reasserted_frames"), R.ReassertedFrames);
		if (Viewport.bHasViewport)
		{
			Details->SetObjectField(TEXT("viewport_size"), SizeJson(Viewport.Size));
		}
		else
		{
			Details->SetField(TEXT("viewport_size"), MakeShared<FJsonValueNull>());
		}
		Details->SetBoolField(TEXT("window_minimized"), Viewport.bMinimized);
		Details->SetBoolField(TEXT("window_cloaked"), MCPUnattended::IsPieWindowCloaked());
		Details->SetBoolField(TEXT("viewport_usable"), Viewport.bUsable);
		// Which render path produced (or would have produced) the image.
		Details->SetStringField(TEXT("render_requested"), Pending->RenderRequested);
		Details->SetStringField(TEXT("render_path"), Pending->bOffscreen ? TEXT("offscreen") : TEXT("window"));
		Details->SetBoolField(TEXT("switched_to_offscreen"), Pending->bSwitchedToOffscreen);
		// The offscreen path draws the viewport client's frame (scene, post, HUD canvas);
		// the Slate/UMG layer is composited only inside a visible window.
		Details->SetBoolField(TEXT("ui_layer_included"), !Pending->bOffscreen);
		if (Pending->bOffscreen && Pending->Offscreen.IsValid())
		{
			Details->SetObjectField(TEXT("offscreen_size"), SizeJson(Pending->Offscreen->GetSize()));
			Details->SetStringField(TEXT("offscreen_size_source"), Pending->OffscreenSizeSource);
			Details->SetNumberField(TEXT("offscreen_draws"), Pending->Offscreen->GetDrawCount());
		}
		Details->SetStringField(TEXT("view_target_before"), R.GameViewTargetName);
		AActor* RestoreTarget = Pending->bRestore ? ResolveRestoreTarget(R) : nullptr;
		Details->SetBoolField(TEXT("restored"), Pending->bRestore);
		Details->SetBoolField(TEXT("parked"), !Pending->bRestore);
		Details->SetStringField(TEXT("view_target_restored_to"), RestoreTarget ? RestoreTarget->GetName() : FString());

		FString Failure;
		FString FailureHint;
		if (!bVerified)
		{
			if (R.EnforcedFrames == 0)
			{
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the PIE world did not tick in %.0fs, so the pose was never applied. No image was written."),
					GiveUpSeconds);
				FailureHint = TEXT("The PIE world is not ticking (a breakpoint, a blocked game thread, or the editor throttled in the background). Resume / foreground the editor, then retry.");
			}
			else if (Pending->bOffscreen && !bRendered)
			{
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the offscreen render drew no view of the player in %.0fs (the world ticked %d time(s))%s%s. No image was written."),
					GiveUpSeconds, R.EnforcedFrames,
					OffscreenProblem.IsEmpty() ? TEXT("") : TEXT(" — "), *OffscreenProblem);
				FailureHint = TEXT("The game viewport client drew no player view into the offscreen target (PIE tearing down, no local player, or the game has world rendering switched off). Check pie_get_state / pie_query players and retry.");
			}
			else if (!bRendered)
			{
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the PIE viewport drew no frame in %.0fs (the world ticked %d time(s)). No image was written."),
					GiveUpSeconds, R.EnforcedFrames);
				FailureHint = TEXT("The game viewport is not being rendered — the PIE window is minimized or hidden, or rendering is suspended. render:\"auto\" (the default) or render:\"offscreen\" renders without the window; or restore the window, then retry.");
			}
			else if (bPoseMatches && Pending->VerifiedFrames >= VerifiedFramesNeeded && !bEnoughDraws)
			{
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the offscreen render reached the pose but made only %d of %d draws in %.0fs. No image was written."),
					Pending->Offscreen.IsValid() ? Pending->Offscreen->GetDrawCount() : 0, OffscreenMinDraws, GiveUpSeconds);
				FailureHint = TEXT("The editor is ticking too slowly to finish the offscreen render in time (a hitch, or the CPU throttle — see mcp_status unattended.throttle). Retry.");
			}
			else if (bPoseMatches && !bDrawUsable)
			{
				// The pose is right; there is just nothing usable to look at.
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the PIE viewport drew no usable frame in %.0fs — %s (viewport %d x %d pixels; at least %d x %d is needed). No image was written."),
					GiveUpSeconds,
					Viewport.bMinimized ? TEXT("the PIE window is minimized") : TEXT("the game viewport is too small to capture"),
					Viewport.Size.X, Viewport.Size.Y, MinUsableViewportPixels, MinUsableViewportPixels);
				FailureHint = TEXT("render:\"window\" needs the PIE window restored (un-minimized) and at least that size. render:\"auto\" (the default) or render:\"offscreen\" renders the frame without the window (no Slate/UMG layer). A minimized window keeps ticking and keeps reporting the pose as rendered, but into a viewport of about one pixel.");
			}
			else
			{
				const FString RequestedFovText = Pending->bHasFov ? FString::Printf(TEXT(" fov %.2f"), Pending->Fov) : FString();
				const FString GameTargetText = R.LastGameViewTargetSeen.IsEmpty() ? R.GameViewTargetName : R.LastGameViewTargetSeen;
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the frame was NOT rendered from the requested pose — rendered (%.1f, %.1f, %.1f) rot (P=%.2f Y=%.2f R=%.2f) fov %.2f, requested (%.1f, %.1f, %.1f) rot (P=%.2f Y=%.2f R=%.2f)%s; off by %.1f units / %.2f deg / %.2f deg fov. No image was written."),
					Rendered.Location.X, Rendered.Location.Y, Rendered.Location.Z,
					Rendered.Rotation.Pitch, Rendered.Rotation.Yaw, Rendered.Rotation.Roll, RenderedFov,
					Pending->Loc.X, Pending->Loc.Y, Pending->Loc.Z,
					Pending->Rot.Pitch, Pending->Rot.Yaw, Pending->Rot.Roll,
					*RequestedFovText,
					Rendered.LocationError, Rendered.RotationError, FovError);
				FailureHint = FString::Printf(
					TEXT("Something decides the rendered view after the camera cache is written: a PlayerController::GetPlayerViewPoint override, a locked FOV on the camera manager, a locked view (LockView / debug camera) or a scene view extension. The game's view target while the rig held the view: '%s'. The pose cannot be honoured in this game state — change the state, or pass the fov the game locks."),
					*GameTargetText);
			}
		}

		// ORDER MATTERS: the bridge's server thread is polling for this capture's
		// failure report or its output file, and merges the details the moment it sees
		// either. So the image is grabbed FIRST — it is the last thing that can fail —
		// into a temporary file next to the real path; the details (now complete, with
		// the image size) are handed over; and only then is the image moved into place
		// or the failure reported. A failed capture therefore never leaves a file at
		// the output path, and a file there always has its details waiting.
		const FString TempPath = Pending->FullPath + TEXT(".capturing");
		IPlatformFile& PlatformFile = FPlatformFileManager::Get().GetPlatformFile();
		PlatformFile.DeleteFile(*TempPath);
		bool bGrabbed = false;
		if (bVerified)
		{
			// The frames that matched have been submitted; make sure they are through
			// the render thread before the window surface is read.
			FlushRenderingCommands();
			FIntPoint ImageSize = FIntPoint::ZeroValue;
			FString GrabProblem;
			if (Pending->bOffscreen && Pending->Offscreen.IsValid())
			{
				// The last offscreen draw is the verified frame; read IT back (no window involved).
				bGrabbed = Pending->Offscreen->SaveToPng(TempPath, ImageSize, GrabProblem);
			}
			else
			{
				bGrabbed = MCPCaptureGameViewportToFile(TempPath, MinUsableViewportPixels, ImageSize, GrabProblem);
			}
			Details->SetObjectField(TEXT("image_size"), SizeJson(ImageSize));
			if (!bGrabbed)
			{
				PlatformFile.DeleteFile(*TempPath);
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the pose was rendered but the %s could not be read back at a usable size — %s (at least %d x %d pixels is needed). No image was written."),
					Pending->bOffscreen ? TEXT("offscreen render target") : TEXT("game viewport"),
					*GrabProblem, MinUsableViewportPixels, MinUsableViewportPixels);
				FailureHint = Pending->bOffscreen
					? TEXT("The offscreen render target could not be read or written (out of GPU memory for that size, or the output directory is not writable). Retry with a smaller width/height or another directory.")
					: TEXT("The PIE window has no usable surface to read (minimized, shrunk to nothing, or mid-teardown). render:\"auto\" or render:\"offscreen\" renders without the window; or restore the window and retry.");
			}
		}

		// The offscreen target (and the switched-off real viewport) are not needed any more.
		Pending->Offscreen.Reset();

		if (bGrabbed)
		{
			Details->SetStringField(TEXT("message"), Pending->bOffscreen
				? TEXT("Captured from the requested pose OFFSCREEN: the viewport client's frame (scene, post-processing, HUD canvas — no Slate/UMG layer) was drawn into a render target of offscreen_size, and the draw's own render record matched the pose for consecutive frames before the read-back (rendered_pose / pose_error / image_size); the file was confirmed on the server thread.")
				: TEXT("Captured from the requested pose: the PIE viewport's own render record matched it for consecutive frames, at a usable viewport size, before the grab (rendered_pose / pose_error / viewport_size / image_size); the file was confirmed on the server thread."));
		}
		MCPEditorState::ReportCaptureDetails(Pending->FullPath, Details);

		if (bGrabbed && !PlatformFile.MoveFile(*Pending->FullPath, *TempPath))
		{
			PlatformFile.DeleteFile(*TempPath);
			PlatformFile.DeleteFile(*Pending->FullPath);
			Failure = TEXT("pie_capture_from_pose: the image was captured but could not be moved to the output path. No image was written.");
			FailureHint = TEXT("The output file is locked or the directory is not writable. Pass another `directory` / `filename` and retry.");
		}
		if (!Failure.IsEmpty())
		{
			MCPEditorState::ReportCaptureFailure(Pending->FullPath, Failure, FailureHint);
		}

		if (Pending->bRestore)
		{
			ReleaseRig(/*bHandViewBack=*/true);
		}
		// restore:false — the rig stays: the camera keeps the pose and EnforcePose keeps
		// the view on it until a later call restores it or PIE ends.
		return false;
	}
}
