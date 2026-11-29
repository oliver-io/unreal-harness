// pie_capture_from_pose — the in-game capture rig. Satellite of
// MCPAutomationCommands.cpp (which owns the dispatch table and the shared
// viewport-grab helper); this file holds FMCPAutomationCommands::HandleCaptureFromPose.
// Pose parsing, the per-session rig and the rendered-view read-back are in
// MCPPoseCapture_Rig.cpp (declared in MCPPoseCapture_Internal.h).
//
// WHAT IT DOES
//   Puts the running game's own view on an exact pose, proves that the frame the
//   renderer drew was taken from that pose, then grabs the game viewport (scene +
//   HUD/UMG, the real game render path). The result carries the pose that was
//   RENDERED; a request that could not be honoured fails and writes no image.
//
// WHY THE VIEW-TARGET APPROACH (and not a scene capture)
//   The tool's contract (docs/USAGE.md §2.18, the capture-pose and video-critique
//   skills) is "the real game render path": the frame includes the HUD / UMG layer
//   and the game's post-process chain, it is what pie_record_* records, and
//   `restore:false` PARKS the live view on the pose for a recording. A
//   USceneCaptureComponent2D renders a second, separate view of the scene — no
//   Slate/UMG, its own post-process and exposure history, a different show-flag
//   set — and cannot park the live viewport at all. It would be a different tool.
//
// ENGINE FACTS THIS RELIES ON (UE 5.7 source, read before writing this file)
//   - Runtime/Engine/Private/LevelTick.cpp, UWorld::Tick:
//       :1818  PlayerController->UpdateCameraManager(DeltaSeconds) — fills the
//              camera cache from whatever the view target is at that moment
//       :2009  ViewLocationsRenderedLastFrame.Reset(); (+ CachedViewInfoRenderedLastFrame)
//       :2031  FWorldDelegates::OnWorldTickEnd.Broadcast(...)        ← the rig enforces here
//   - Runtime/Engine/Private/PlayerCameraManager.cpp:
//       :381   a view target that is an ACameraActor is read with
//              CamActor->GetCameraComponent()->GetCameraView(DeltaTime, OutVT.POV)
//       :704   GetFOVAngle() = LockedFOV > 0 ? LockedFOV : the camera cache's FOV
//       :117   SetViewTarget(nullptr) falls back to the owning controller
//   - Runtime/Engine/Private/LocalPlayer.cpp:704, ULocalPlayer::GetViewPoint — the
//       scene view is built from the camera manager's camera cache, with FOV from
//       GetFOVAngle() and location/rotation from PlayerController->GetPlayerViewPoint
//       (a game can override that), then scene view extensions' SetupViewPoint.
//   - Editor/UnrealEd/Private/EditorEngine.cpp:2428, UEditorEngine::Tick — the PIE
//       viewport is drawn (GameViewport->Viewport->Draw()) in the same engine tick,
//       AFTER the worlds ticked.
//   - Runtime/Engine/Private/GameViewportClient.cpp:1814, UGameViewportClient::Draw —
//       for every view it draws, appends the view's matrices to
//       World->CachedViewInfoRenderedLastFrame (ViewToWorld = the inverse view matrix).
//       This is the record of what was RENDERED, written by the draw itself, and it is
//       what the rig verifies against — not the camera cache it wrote.
//   - Runtime/Launch/Private/LaunchEngineLoop.cpp: GEngine->Tick (:5828) and the
//       Slate tick (:5960) run before FTSTicker::GetCoreTicker().Tick (:6072) — so the
//       rig's deferred check runs after this frame's world tick AND draw.
//   - View space: X = right, Y = up, Z = forward (the axis swap at the end of the
//       view matrix), so ViewToWorld's Z axis is the camera's world forward vector.

#include "Commands/MCPAutomationCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPEditorState.h"
#include "MCPPoseCapture_Internal.h"

#include "Camera/CameraActor.h"
#include "Camera/CameraComponent.h"
#include "Camera/CameraTypes.h"
#include "Camera/PlayerCameraManager.h"
#include "Containers/Ticker.h"
#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "Engine/World.h"
#include "GameFramework/Pawn.h"
#include "GameFramework/PlayerController.h"
#include "HAL/PlatformFileManager.h"
#include "HAL/PlatformTime.h"
#include "Misc/DateTime.h"
#include "Misc/Paths.h"
#include "RenderingThread.h"
#include "Widgets/SWindow.h"

// Defined in MCPAutomationCommands.cpp: PrintWindow grab of the PIE game viewport.
// Writes nothing (and says why) when the window is minimized or the image would be
// smaller than MinDimension on a side.
bool MCPCaptureGameViewportToFile(const FString& FullPath, int32 MinDimension, FIntPoint& OutSize, FString& OutProblem);

namespace MCPPoseCapture
{
	/**
	 * The game viewport as the capture would find it right now. A MINIMIZED PIE window
	 * is the case this exists for: the engine keeps "drawing" it (the rendered-view
	 * record is written, at the requested pose), but into a viewport of about one
	 * pixel — the pose check alone passed and a 1x1 image was written as a success.
	 * A frame only counts toward verification when the viewport is usable.
	 */
	struct FViewportState
	{
		FIntPoint Size = FIntPoint::ZeroValue;
		bool bHasViewport = false;
		bool bMinimized = false;
		bool bUsable = false;
	};

	static FViewportState ReadViewportState()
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

	static TSharedPtr<FJsonObject> SizeJson(const FIntPoint& Size)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetNumberField(TEXT("x"), Size.X);
		Obj->SetNumberField(TEXT("y"), Size.Y);
		return Obj;
	}

	/** One capture between its handler returning and its deferred grab. */
	struct FPendingCapture
	{
		FString FullPath;
		uint32 Serial = 0;
		FVector Loc = FVector::ZeroVector;
		FRotator Rot = FRotator::ZeroRotator;
		bool bHasFov = false;
		double Fov = 0.0;
		bool bRestore = true;
		double StartSeconds = 0.0;
		/** Consecutive drawn frames that matched the request. */
		int32 VerifiedFrames = 0;
	};

	/**
	 * The deferred half of a capture, run from the core ticker — i.e. after this
	 * engine tick's world tick AND viewport draw, so the world's rendered-view record
	 * describes the frame that was just drawn. Returns true to be called again next
	 * frame, false when the capture is over (file written or failure reported).
	 */
	static bool TickPendingCapture(const TSharedRef<FPendingCapture>& Pending)
	{
		FRig& R = Rig();
		if (R.Serial != Pending->Serial)
		{
			// A newer pie_capture_from_pose took the rig over; this one must not touch it.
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
			ReleaseRig(/*bHandViewBack=*/false);
			MCPEditorState::ReportCaptureFailure(Pending->FullPath,
				TEXT("pie_capture_from_pose: the PIE session (or its player controller) went away before the pose was captured. No image was written."),
				TEXT("PIE ended or the player controller was destroyed mid-capture. Check pie_get_state and retry."));
			return false;
		}

		// What was actually drawn this frame, from the draw's own record.
		FRenderedView Rendered;
		const bool bRendered = ReadRenderedView(World, Pending->Loc, Pending->Rot, Rendered);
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
		const FViewportState Viewport = ReadViewportState();
		Pending->VerifiedFrames = (bPoseMatches && Viewport.bUsable) ? Pending->VerifiedFrames + 1 : 0;

		const bool bGaveUp = FPlatformTime::Seconds() - Pending->StartSeconds > GiveUpSeconds;
		if (Pending->VerifiedFrames < VerifiedFramesNeeded && !bGaveUp)
		{
			return true; // keep waiting for drawn frames at the pose
		}
		const bool bVerified = Pending->VerifiedFrames >= VerifiedFramesNeeded;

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
		Details->SetBoolField(TEXT("viewport_usable"), Viewport.bUsable);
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
			else if (!bRendered)
			{
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the PIE viewport drew no frame in %.0fs (the world ticked %d time(s)). No image was written."),
					GiveUpSeconds, R.EnforcedFrames);
				FailureHint = TEXT("The game viewport is not being rendered — the PIE window is minimized or hidden, or rendering is suspended. Restore the window, then retry.");
			}
			else if (bPoseMatches && !Viewport.bUsable)
			{
				// The pose is right; there is just nothing usable to look at.
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the PIE viewport drew no usable frame in %.0fs — %s (viewport %d x %d pixels; at least %d x %d is needed). No image was written."),
					GiveUpSeconds,
					Viewport.bMinimized ? TEXT("the PIE window is minimized") : TEXT("the game viewport is too small to capture"),
					Viewport.Size.X, Viewport.Size.Y, MinUsableViewportPixels, MinUsableViewportPixels);
				FailureHint = TEXT("Restore (un-minimize) the PIE window, or enlarge it, then retry. A minimized window keeps ticking and keeps reporting the pose as rendered, but into a viewport of about one pixel.");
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
			bGrabbed = MCPCaptureGameViewportToFile(TempPath, MinUsableViewportPixels, ImageSize, GrabProblem);
			Details->SetObjectField(TEXT("image_size"), SizeJson(ImageSize));
			if (!bGrabbed)
			{
				PlatformFile.DeleteFile(*TempPath);
				Failure = FString::Printf(
					TEXT("pie_capture_from_pose: the pose was rendered but the game viewport could not be read back at a usable size — %s (at least %d x %d pixels is needed). No image was written."),
					*GrabProblem, MinUsableViewportPixels, MinUsableViewportPixels);
				FailureHint = TEXT("The PIE window has no usable surface to read (minimized, shrunk to nothing, or mid-teardown). Restore the window and retry.");
			}
		}

		if (bGrabbed)
		{
			Details->SetStringField(TEXT("message"),
				TEXT("Captured from the requested pose: the PIE viewport's own render record matched it for consecutive frames, at a usable viewport size, before the grab (rendered_pose / pose_error / viewport_size / image_size); the file was confirmed on the server thread."));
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

// ---------------------------------------------------------------------------
// Reproduce a camera pose inside the LIVE PIE world and screenshot it. Deferred
// by nature (the pose has to be rendered first): the handler returns status
// "requested"; the bridge confirms the output file — or the reported refusal —
// on the server thread and merges the capture's details into the result.
// ---------------------------------------------------------------------------
TSharedPtr<FJsonObject> FMCPAutomationCommands::HandleCaptureFromPose(
	const TSharedPtr<FJsonObject>& Params)
{
	using namespace MCPPoseCapture;

	if (!GEditor || !GEditor->IsPlaySessionInProgress())
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("No PIE session in progress."),
			EMCPErrorCode::NotInPie,
			TEXT("pie_capture_from_pose reproduces a pose INSIDE the running game. Start PIE first (pie_start), then retry."));
	}

	// The pose. Parsed strictly: an unreadable pose is an error, never the origin.
	double LocValues[3] = { 0.0, 0.0, 0.0 };
	double RotValues[3] = { 0.0, 0.0, 0.0 };
	FString Problem;
	if (!ReadTriple(Params, TEXT("location"), TEXT("x"), TEXT("y"), TEXT("z"), LocValues, Problem) ||
		!ReadTriple(Params, TEXT("rotation"), TEXT("pitch"), TEXT("yaw"), TEXT("roll"), RotValues, Problem))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("pie_capture_from_pose: %s."), *Problem),
			EMCPErrorCode::InvalidArgument,
			TEXT("Pass location {x,y,z} and rotation {pitch,yaw,roll} (degrees), exactly as editor_viewport_get_camera returns them; [x,y,z] / [pitch,yaw,roll] arrays are accepted too. Nothing was captured."));
	}
	const FVector Loc(LocValues[0], LocValues[1], LocValues[2]);
	const FRotator Rot(RotValues[0], RotValues[1], RotValues[2]);

	double Fov = 0.0;
	const bool bHasFov = Params->TryGetNumberField(TEXT("fov"), Fov);
	if (bHasFov && !(Fov > 0.0 && Fov < 180.0))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("pie_capture_from_pose: fov %.3f is out of range."), Fov),
			EMCPErrorCode::OutOfRange,
			TEXT("`fov` is the horizontal field of view in degrees, greater than 0 and less than 180. Omit it for the camera default (90)."));
	}
	double Aspect = 0.0;
	const bool bHasAspect = Params->TryGetNumberField(TEXT("aspect"), Aspect) && Aspect > 0.0;
	bool bRestore = true;
	Params->TryGetBoolField(TEXT("restore"), bRestore);

	UWorld* PieWorld = nullptr;
	bool bAnyPieWorld = false;
	APlayerController* PC = FindLocalPiePlayer(PieWorld, bAnyPieWorld);
	if (!bAnyPieWorld)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("PIE is starting but no PIE world is available yet."),
			EMCPErrorCode::EngineBusy,
			TEXT("The PIE world has not finished spawning. Poll pie_get_state until is_running, then retry."));
	}
	if (!PC || !PC->PlayerCameraManager)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("No local player controller (with a camera manager) in the PIE session."),
			EMCPErrorCode::NotInPie,
			TEXT("The capture drives a local player's view; the PIE session has no local player controller yet (still logging in, or a dedicated-server-only session). Poll pie_query players, then retry."));
	}

	// Nothing to capture into? Say so now, before the view is touched. (The deferred
	// half checks again on every frame: the window can be minimized mid-capture.)
	{
		const FViewportState Viewport = ReadViewportState();
		if (!Viewport.bUsable)
		{
			TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(
					TEXT("pie_capture_from_pose: %s (viewport %d x %d pixels; at least %d x %d is needed). Nothing was captured and no image was written."),
					!Viewport.bHasViewport ? TEXT("the PIE session has no game viewport")
						: Viewport.bMinimized ? TEXT("the PIE window is minimized")
						: TEXT("the game viewport is too small to capture"),
					Viewport.Size.X, Viewport.Size.Y, MinUsableViewportPixels, MinUsableViewportPixels),
				EMCPErrorCode::EngineBusy,
				TEXT("Restore (un-minimize) the PIE window, or enlarge it, then retry. The view was not touched."));
			Err->SetObjectField(TEXT("viewport_size"), SizeJson(Viewport.Size));
			Err->SetBoolField(TEXT("window_minimized"), Viewport.bMinimized);
			Err->SetBoolField(TEXT("viewport_usable"), false);
			Err->SetBoolField(TEXT("pose_verified"), false);
			return Err;
		}
	}

	// Resolve output path (mirror HandleTakeScreenshot's defaults).
	FString Directory;
	if (!Params->TryGetStringField(TEXT("directory"), Directory) || Directory.IsEmpty())
	{
		Directory = FPaths::ScreenShotDir();
	}
	FString Filename;
	if (!Params->TryGetStringField(TEXT("filename"), Filename) || Filename.IsEmpty())
	{
		Filename = FString::Printf(TEXT("MCP_PoseCapture_%s"),
			*FDateTime::Now().ToString(TEXT("%Y%m%d_%H%M%S")));
	}
	if (!Filename.EndsWith(TEXT(".png"))) { Filename += TEXT(".png"); }
	const FString FullPath = FPaths::ConvertRelativePathToFull(FPaths::Combine(Directory, Filename));
	FPlatformFileManager::Get().GetPlatformFile().CreateDirectoryTree(*FPaths::GetPath(FullPath));
	// The bridge confirms this capture by the output file APPEARING. A file left at
	// the same path by an earlier capture would be reported as this one — remove it,
	// and likewise anything an earlier, abandoned capture reported for this path.
	FPlatformFileManager::Get().GetPlatformFile().DeleteFile(*FullPath);
	MCPEditorState::ConsumeCaptureDetails(FullPath);
	{
		FString StaleMessage;
		FString StaleHint;
		MCPEditorState::ConsumeCaptureFailure(FullPath, StaleMessage, StaleHint);
	}

	// A rig left over from another PIE session (or another player) is not this one's.
	FRig& R = Rig();
	if (R.World.Get() != PieWorld || R.PC.Get() != PC)
	{
		ReleaseRig(/*bHandViewBack=*/false);
	}
	++R.Serial;
	R.World = PieWorld;
	R.PC = PC;
	R.EnforcedFrames = 0;
	R.ReassertedFrames = 0;
	R.LastGameViewTargetSeen.Reset();

	// Record the GAME's view target — only when the view is not already on a rig
	// camera. After a `restore:false` call the view target IS the parked rig camera;
	// recording that as "previous" is how the original used to get lost.
	AActor* CurrentViewTarget = PC->GetViewTarget();
	if (CurrentViewTarget && !IsRigCamera(CurrentViewTarget))
	{
		R.GameViewTarget = CurrentViewTarget;
		R.GameViewTargetName = CurrentViewTarget->GetName();
		R.bHasGameViewTarget = true;
	}
	const bool bViewWasParked = IsRigCamera(CurrentViewTarget);
	const bool bGameViewTargetIsOwnPawn = R.GameViewTarget.IsValid() && R.GameViewTarget.Get() == PC->GetPawn();

	// One rig camera per session: a parked one is moved, not joined by a second.
	ACameraActor* Cam = R.Cam.Get();
	if (!Cam)
	{
		FActorSpawnParameters SpawnParams;
		SpawnParams.ObjectFlags |= RF_Transient;
		SpawnParams.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
		Cam = PieWorld->SpawnActor<ACameraActor>(ACameraActor::StaticClass(), Loc, Rot, SpawnParams);
		if (!Cam)
		{
			return FMCPCommonUtils::CreateErrorResponse(
				TEXT("Failed to spawn the capture camera in the PIE world."),
				EMCPErrorCode::Internal,
				TEXT("SpawnActor<ACameraActor> returned null. Retry; if persistent, the PIE world may be tearing down."));
		}
		Cam->Tags.AddUnique(RigCameraTag());
		R.Cam = Cam;
	}
	UCameraComponent* CamComp = Cam->GetCameraComponent();
	if (!CamComp)
	{
		ReleaseRig(/*bHandViewBack=*/true);
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("The capture camera has no camera component."),
			EMCPErrorCode::Internal,
			TEXT("ACameraActor::GetCameraComponent returned null. Nothing was captured."));
	}

	// Set the pose on the ACTOR explicitly (a reused camera has the previous pose),
	// and everything else the view depends on, so no earlier call leaks into this one.
	Cam->SetActorLocationAndRotation(Loc, Rot, /*bSweep=*/false, nullptr, ETeleportType::TeleportPhysics);
	CamComp->SetFieldOfView(bHasFov ? static_cast<float>(Fov) : 90.0f);
	CamComp->SetConstraintAspectRatio(bHasAspect);
	if (bHasAspect)
	{
		CamComp->SetAspectRatio(static_cast<float>(Aspect));
	}

	// Read the camera back through the same call the camera manager uses for a
	// camera-actor view target. If the view it would hand over is not the request,
	// stop here — before the view is touched.
	{
		FMinimalViewInfo Probe;
		CamComp->GetCameraView(0.0f, Probe);
		const double ProbeLocError = FVector::Dist(Probe.Location, Loc);
		const double ProbeRotError = RotationErrorDegrees(Probe.Rotation, Rot);
		if (ProbeLocError > LocationToleranceUnits || ProbeRotError > RotationToleranceDegrees)
		{
			const FString HandedTo = ReleaseRig(/*bHandViewBack=*/true);
			TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(
					TEXT("pie_capture_from_pose: the capture camera could not be placed at the requested pose — it reads (%.1f, %.1f, %.1f) rot (P=%.2f Y=%.2f R=%.2f), off by %.1f units / %.2f deg. No image was written."),
					Probe.Location.X, Probe.Location.Y, Probe.Location.Z,
					Probe.Rotation.Pitch, Probe.Rotation.Yaw, Probe.Rotation.Roll,
					ProbeLocError, ProbeRotError),
				EMCPErrorCode::Internal,
				TEXT("The camera actor did not take the transform it was given. This is a harness defect — report it with the requested pose."));
			Err->SetObjectField(TEXT("requested_pose"), PoseJson(Loc, Rot, bHasFov, Fov));
			Err->SetStringField(TEXT("view_target_restored_to"), HandedTo);
			return Err;
		}
	}

	PC->SetViewTargetWithBlend(Cam, 0.0f);

	// The view-target swap alone is not enough: a game that owns its camera (a
	// spectator following another pawn, a cinematic) re-asserts its own view target
	// during the world tick. The pose is therefore enforced at the end of every
	// world tick (EnforcePose) for as long as the rig holds the view — through the
	// capture, and while parked.
	if (!R.TickEndHandle.IsValid())
	{
		R.TickEndHandle = FWorldDelegates::OnWorldTickEnd.AddLambda(
			[](UWorld* TickedWorld, ELevelTick /*TickType*/, float /*DeltaSeconds*/)
			{
				EnforcePose(TickedWorld);
			});
	}

	TSharedRef<FPendingCapture> Pending = MakeShared<FPendingCapture>();
	Pending->FullPath = FullPath;
	Pending->Serial = R.Serial;
	Pending->Loc = Loc;
	Pending->Rot = Rot;
	Pending->bHasFov = bHasFov;
	Pending->Fov = Fov;
	Pending->bRestore = bRestore;
	Pending->StartSeconds = FPlatformTime::Seconds();
	FTSTicker::GetCoreTicker().AddTicker(FTickerDelegate::CreateLambda(
		[Pending](float) -> bool
		{
			return TickPendingCapture(Pending);
		}), 0.0f);

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetStringField(TEXT("file_path"), FullPath);
	Result->SetStringField(TEXT("path"), FullPath);
	Result->SetStringField(TEXT("status"), TEXT("requested"));
	Result->SetBoolField(TEXT("restored"), bRestore);
	Result->SetObjectField(TEXT("requested_pose"), PoseJson(Loc, Rot, bHasFov, Fov));
	Result->SetStringField(TEXT("view_target_before"), R.GameViewTargetName);
	Result->SetBoolField(TEXT("view_target_was_own_pawn"), bGameViewTargetIsOwnPawn);
	Result->SetBoolField(TEXT("view_was_parked"), bViewWasParked);
	Result->SetStringField(TEXT("message"),
		TEXT("In-game capture requested; the bridge confirms the rendered pose and the output file on the server thread before returning."));
	return Result;
}
