#pragma once

// Internal to the pie_capture_from_pose implementation — shared by
//   MCPAutomationCommands_PoseCapture.cpp  (the command handler + its deferred grab)
//   MCPPoseCapture_Rig.cpp                 (pose parsing, the per-session rig, the
//                                           rendered-view read-back)
// The design notes and the engine facts both rely on are at the top of
// MCPAutomationCommands_PoseCapture.cpp.

#include "CoreMinimal.h"
#include "Json.h"
#include "UObject/WeakObjectPtr.h"

class AActor;
class ACameraActor;
class APlayerController;
class UWorld;

namespace MCPPoseCapture
{
	/** Rendered-vs-requested tolerances. Beyond these the capture fails. */
	constexpr double LocationToleranceUnits = 1.0;
	constexpr double RotationToleranceDegrees = 0.1;
	constexpr double FovToleranceDegrees = 0.05;
	/** Consecutive rendered frames that must show the requested pose before the grab. */
	constexpr int32 VerifiedFramesNeeded = 3;
	/**
	 * Smallest game viewport (and smallest image) a capture accepts, per side, in pixels.
	 * A minimized PIE window keeps "drawing" into a viewport of about one pixel; a frame
	 * like that never counts as verified and is never written to disk.
	 */
	constexpr int32 MinUsableViewportPixels = 64;
	/** Shorter than the bridge's own wait for the file (MCPAwaitScreenshotFile, 12 s). */
	constexpr double GiveUpSeconds = 8.0;

	/**
	 * The rig of the current PIE session. Game thread only. One camera actor, kept
	 * across calls while the view is parked (`restore:false`), and the view target
	 * the GAME wants — recorded when the rig first takes the view and kept up to
	 * date while it holds it — which is what `restore:true` hands the view back to.
	 */
	struct FRig
	{
		TWeakObjectPtr<UWorld> World;
		TWeakObjectPtr<APlayerController> PC;
		TWeakObjectPtr<ACameraActor> Cam;

		/** The game's view target: never one of the rig's own cameras. */
		TWeakObjectPtr<AActor> GameViewTarget;
		FString GameViewTargetName;
		bool bHasGameViewTarget = false;

		FDelegateHandle TickEndHandle;
		/** Bumped by every call; a deferred grab that finds a newer one stands down. */
		uint32 Serial = 0;

		// Counters of the capture in flight (reset by each call).
		int32 EnforcedFrames = 0;
		int32 ReassertedFrames = 0;
		FString LastGameViewTargetSeen;
	};

	/** The one rig (function-local static). */
	FRig& Rig();

	/** The tag every rig camera carries, so one is never mistaken for the game's view target. */
	FName RigCameraTag();
	bool IsRigCamera(const AActor* Actor);

	/**
	 * Read a 3-number field given either as an object ({x,y,z} / {pitch,yaw,roll} —
	 * the shape the MCP server sends and editor_viewport_get_camera returns) or as a
	 * 3-element array. Anything else is an error: a pose that cannot be read must
	 * never silently become the origin.
	 */
	bool ReadTriple(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field,
		const TCHAR* Key0, const TCHAR* Key1, const TCHAR* Key2, double Out[3], FString& OutProblem);

	TSharedPtr<FJsonObject> VectorJson(const FVector& V);
	TSharedPtr<FJsonObject> RotatorJson(const FRotator& R);
	/** {location, rotation} (+ fov when bHasFov). */
	TSharedPtr<FJsonObject> PoseJson(const FVector& Location, const FRotator& Rotation, bool bHasFov, double Fov);

	double AngleBetweenDegrees(const FVector& A, const FVector& B);
	/** Largest of the angles between the two rotations' forward and up vectors, in degrees. */
	double RotationErrorDegrees(const FRotator& A, const FRotator& B);

	struct FRenderedView
	{
		FVector Location = FVector::ZeroVector;
		FRotator Rotation = FRotator::ZeroRotator;
		/** Horizontal FOV of the frustum that was drawn; 0 for a non-perspective view. */
		double HorizontalFov = 0.0;
		double LocationError = 0.0;
		double RotationError = 0.0;
	};

	/**
	 * The view the PIE world's game viewport drew in its most recent draw, taken from
	 * the record UGameViewportClient::Draw writes (World->CachedViewInfoRenderedLastFrame).
	 * With several views (split screen) the one closest to the requested pose is
	 * returned. False when the world has not been drawn since its last tick — nothing
	 * was rendered.
	 */
	bool ReadRenderedView(const UWorld* World, const FVector& WantLocation, const FRotator& WantRotation, FRenderedView& Out);

	/** What the view goes back to: the game's own view target, else the pawn, else the controller. */
	AActor* ResolveRestoreTarget(const FRig& R);

	/**
	 * Dismantle the rig: stop enforcing, optionally hand the view back, destroy every
	 * rig camera in the world. Returns the name of the actor the view was handed to
	 * ("" when it was not handed back).
	 */
	FString ReleaseRig(bool bHandViewBack);

	/**
	 * Run at the end of every tick of the rig's world — after every camera decision
	 * the game made this frame, before the frame is drawn. Puts the view target back
	 * on the rig camera if the game moved it (remembering where the game wanted it:
	 * that is what the view is handed back to), then writes the rig camera's view
	 * into the camera cache the scene view is built from.
	 */
	void EnforcePose(UWorld* TickedWorld);

	/** The first PIE world that has a LOCAL player controller (a dedicated-server world has none). */
	APlayerController* FindLocalPiePlayer(UWorld*& OutWorld, bool& bOutAnyPieWorld);
}
