// pie_capture_from_pose — the in-game capture rig. Satellite of
// MCPAutomationCommands.cpp (which owns the dispatch table and the shared
// viewport-grab helper); this file holds FMCPAutomationCommands::HandleCaptureFromPose.
// Pose parsing, the per-session rig and the rendered-view read-back are in
// MCPPoseCapture_Rig.cpp; the capture in flight (verification, grab) in
// MCPPoseCapture_Deferred.cpp; the offscreen render path in MCPPoseCapture_Offscreen.cpp
// (all declared in MCPPoseCapture_Internal.h).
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
// RENDER PATHS (`render`)
//   "window"    — the grab described above: PrintWindow of the PIE window, scene + HUD +
//                 Slate/UMG. Needs the window un-minimized and the viewport >= 64 x 64.
//   "offscreen" — the viewport client's frame drawn into a render target of `width` x
//                 `height` (MCPPoseCapture_Offscreen.cpp): the same player view, view
//                 target and post-processing, the HUD canvas — NOT the Slate/UMG layer.
//                 Needs no visible window. The pose is verified against the records the
//                 offscreen draw itself appended.
//   "auto"      — the window when it is usable and not cloaked, else offscreen; a window
//                 minimized mid-capture switches the capture to offscreen.
//   Unattended verification passes (the editor minimized or on another virtual desktop)
//   rely on "auto". `require_ui:true` refuses instead of going offscreen.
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
#include "MCPUnattended.h"

#include "Camera/CameraActor.h"
#include "Camera/CameraComponent.h"
#include "Camera/CameraTypes.h"
#include "Camera/PlayerCameraManager.h"
#include "Containers/Ticker.h"
#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "Engine/LocalPlayer.h"
#include "Engine/World.h"
#include "GameFramework/Pawn.h"
#include "GameFramework/PlayerController.h"
#include "HAL/PlatformFileManager.h"
#include "HAL/PlatformTime.h"
#include "Misc/DateTime.h"
#include "Misc/Paths.h"
#include "RenderingThread.h"
#include "Settings/LevelEditorPlaySettings.h"
#include "Widgets/SWindow.h"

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

	// ── Render path ─────────────────────────────────────────────────────────
	// render:"window" grabs the PIE window (scene + HUD + Slate/UMG) and needs it
	// usable; render:"offscreen" draws the viewport client's frame into a render
	// target (no Slate/UMG layer) and needs no window at all; render:"auto" (default)
	// takes the window when it is usable and not cloaked (another virtual desktop),
	// else offscreen — and switches to offscreen if the window is minimized mid-capture.
	FString RenderMode = TEXT("auto");
	Params->TryGetStringField(TEXT("render"), RenderMode);
	if (RenderMode != TEXT("auto") && RenderMode != TEXT("window") && RenderMode != TEXT("offscreen"))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("pie_capture_from_pose: render '%s' is not one of auto, window, offscreen."), *RenderMode),
			EMCPErrorCode::InvalidArgument,
			TEXT("`render` is \"auto\" (default), \"window\" or \"offscreen\". Nothing was captured."));
	}
	double WidthValue = 0.0;
	double HeightValue = 0.0;
	const bool bHasWidth = Params->TryGetNumberField(TEXT("width"), WidthValue);
	const bool bHasHeight = Params->TryGetNumberField(TEXT("height"), HeightValue);
	if (bHasWidth != bHasHeight)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("pie_capture_from_pose: width and height go together."),
			EMCPErrorCode::InvalidArgument,
			TEXT("Pass both `width` and `height` (the offscreen image size), or neither. Nothing was captured."));
	}
	const bool bHasSize = bHasWidth && bHasHeight;
	const FIntPoint RequestedSize(FMath::RoundToInt32(WidthValue), FMath::RoundToInt32(HeightValue));
	if (bHasSize && RenderMode == TEXT("window"))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("pie_capture_from_pose: width/height size the OFFSCREEN render; render:\"window\" captures the window at its own size."),
			EMCPErrorCode::InvalidArgument,
			TEXT("Drop width/height, or use render:\"offscreen\" (or \"auto\", where width/height select the offscreen path). Nothing was captured."));
	}
	if (bHasSize && (RequestedSize.X < MinUsableViewportPixels || RequestedSize.Y < MinUsableViewportPixels ||
		RequestedSize.X > MaxOffscreenPixels || RequestedSize.Y > MaxOffscreenPixels))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("pie_capture_from_pose: width/height %d x %d is out of range."), RequestedSize.X, RequestedSize.Y),
			EMCPErrorCode::OutOfRange,
			FString::Printf(TEXT("Each side must be %d..%d pixels. Nothing was captured."), MinUsableViewportPixels, MaxOffscreenPixels));
	}
	bool bRequireUi = false;
	Params->TryGetBoolField(TEXT("require_ui"), bRequireUi);

	// Nothing to capture into? Say so now, before the view is touched. (The deferred
	// half checks again on every frame: the window can be minimized mid-capture.)
	const FViewportState Viewport = ReadViewportState();
	const bool bCloaked = MCPUnattended::IsPieWindowCloaked();
	const bool bOffscreen = RenderMode == TEXT("offscreen") ||
		(RenderMode == TEXT("auto") && (bHasSize || !Viewport.bUsable || bCloaked));
	{
		auto Refuse = [&Viewport, bCloaked](const FString& Message, const FString& Hint) -> TSharedPtr<FJsonObject>
		{
			TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(Message, EMCPErrorCode::EngineBusy, Hint);
			Err->SetObjectField(TEXT("viewport_size"), SizeJson(Viewport.Size));
			Err->SetBoolField(TEXT("window_minimized"), Viewport.bMinimized);
			Err->SetBoolField(TEXT("window_cloaked"), bCloaked);
			Err->SetBoolField(TEXT("viewport_usable"), Viewport.bUsable);
			Err->SetBoolField(TEXT("pose_verified"), false);
			return Err;
		};
		if (!Viewport.bHasViewport)
		{
			return Refuse(
				TEXT("pie_capture_from_pose: the PIE session has no game viewport. Nothing was captured and no image was written."),
				TEXT("The capture draws the local player's game viewport; this PIE session has none yet (still starting) or none at all. Poll pie_get_state, then retry."));
		}
		if (!bOffscreen && !Viewport.bUsable)
		{
			return Refuse(
				FString::Printf(
					TEXT("pie_capture_from_pose: %s (viewport %d x %d pixels; at least %d x %d is needed) and render:\"window\" was asked for. Nothing was captured and no image was written."),
					Viewport.bMinimized ? TEXT("the PIE window is minimized") : TEXT("the game viewport is too small to capture"),
					Viewport.Size.X, Viewport.Size.Y, MinUsableViewportPixels, MinUsableViewportPixels),
				TEXT("Restore (un-minimize) or enlarge the PIE window, or use render:\"auto\" / \"offscreen\", which render without the window (no Slate/UMG layer). The view was not touched."));
		}
		if (bOffscreen && bRequireUi)
		{
			return Refuse(
				FString::Printf(
					TEXT("pie_capture_from_pose: require_ui is set but the capture would be OFFSCREEN (%s), which cannot include the Slate/UMG layer. Nothing was captured and no image was written."),
					RenderMode == TEXT("offscreen") ? TEXT("render:\"offscreen\"")
						: bHasSize ? TEXT("width/height were given")
						: bCloaked ? TEXT("the PIE window is on another virtual desktop (cloaked)")
						: Viewport.bMinimized ? TEXT("the PIE window is minimized")
						: TEXT("the game viewport is too small")),
				TEXT("UMG widgets are Slate widgets composited inside the visible window, laid out at the live viewport's size; an offscreen render has only the viewport client's frame (scene, post-processing, HUD canvas). Make the PIE window visible and un-minimized (it need not be focused or in front), or drop require_ui. The view was not touched."));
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
	Pending->RenderRequested = RenderMode;
	Pending->bRequireUi = bRequireUi;
	Pending->bHasRequestedSize = bHasSize;
	Pending->RequestedSize = RequestedSize;
	if (bOffscreen)
	{
		FString OffscreenProblem;
		if (!BeginOffscreen(*Pending, R, Viewport, OffscreenProblem))
		{
			const FString HandedTo = ReleaseRig(/*bHandViewBack=*/true);
			TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("pie_capture_from_pose: the offscreen render could not be set up — %s. No image was written."), *OffscreenProblem),
				EMCPErrorCode::EngineBusy,
				TEXT("The PIE game viewport client is not available to draw offscreen (PIE starting or ending). Poll pie_get_state and retry."));
			Err->SetStringField(TEXT("view_target_restored_to"), HandedTo);
			return Err;
		}
	}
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
	Result->SetStringField(TEXT("render_requested"), RenderMode);
	Result->SetStringField(TEXT("render_path"), bOffscreen ? TEXT("offscreen") : TEXT("window"));
	Result->SetStringField(TEXT("message"),
		TEXT("In-game capture requested; the bridge confirms the rendered pose and the output file on the server thread before returning."));
	return Result;
}
