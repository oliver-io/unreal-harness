#pragma once

// Internal to the pie_capture_from_pose implementation — shared by
//   MCPAutomationCommands_PoseCapture.cpp  (the command handler + its deferred grab)
//   MCPPoseCapture_Rig.cpp                 (pose parsing, the per-session rig, the
//                                           rendered-view read-back)
//   MCPPoseCapture_Deferred.cpp            (the capture in flight: verification and grab)
//   MCPPoseCapture_Offscreen.cpp           (the offscreen render path)
// The design notes and the engine facts both rely on are at the top of
// MCPAutomationCommands_PoseCapture.cpp.

#include "CoreMinimal.h"
#include "Json.h"
#include "Templates/UniquePtr.h"
#include "UObject/WeakObjectPtr.h"

class AActor;
class ACameraActor;
class APlayerController;
class UGameViewportClient;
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
	/** Largest offscreen render, per side, in pixels. */
	constexpr int32 MaxOffscreenPixels = 8192;
	/**
	 * Offscreen draws before the read-back (the last VerifiedFramesNeeded of them at the
	 * pose): the first draws of a view state at a new size have no temporal history.
	 */
	constexpr int32 OffscreenMinDraws = 8;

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
	 * was rendered. Only records from index FirstRecord on are considered (an offscreen
	 * draw passes the count from before it drew, so only ITS views count).
	 */
	bool ReadRenderedView(const UWorld* World, const FVector& WantLocation, const FRotator& WantRotation, FRenderedView& Out, int32 FirstRecord = 0);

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

	// ── Offscreen render path (MCPPoseCapture_Offscreen.cpp, design notes there) ──

	/** A FDummyViewport of a chosen size; defined in MCPPoseCapture_Offscreen.cpp. */
	class FOffscreenTargetViewport;

	/**
	 * One capture's offscreen render: the PIE game viewport client's full frame (scene,
	 * post-processing, HUD canvas, debug canvas — NOT the Slate/UMG layer) drawn into a
	 * render target of a chosen size, once per call to Draw, and read back by SaveToPng.
	 * While one exists the real viewport's world rendering is switched off (it would reset
	 * the player's temporal history at its ~1-pixel minimized size); Release / the
	 * destructor switch it back. Game thread only. Not copyable.
	 */
	class FOffscreenRender
	{
	public:
		FOffscreenRender() = default;
		~FOffscreenRender();
		FOffscreenRender(const FOffscreenRender&) = delete;
		FOffscreenRender& operator=(const FOffscreenRender&) = delete;

		/** Allocate the target (once). False with OutProblem when the size or the client is unusable. */
		bool Begin(UGameViewportClient* InClient, const FIntPoint& InSize, FString& OutProblem);
		/**
		 * Draw one full frame into the target now. OutFirstViewRecord is the index of the
		 * first World->CachedViewInfoRenderedLastFrame entry this draw appended.
		 */
		bool Draw(int32& OutFirstViewRecord, FString& OutProblem);
		/** Flush, read the last drawn frame back and write it as a PNG. */
		bool SaveToPng(const FString& FullPath, FIntPoint& OutSize, FString& OutProblem);
		/** Free the target and switch the real viewport's world rendering back. Idempotent. */
		void Release();

		bool IsActive() const { return Target != nullptr; }
		FIntPoint GetSize() const { return Size; }
		int32 GetDrawCount() const { return DrawCount; }

	private:
		FOffscreenTargetViewport* Target = nullptr;
		TWeakObjectPtr<UGameViewportClient> Client;
		FIntPoint Size = FIntPoint::ZeroValue;
		int32 DrawCount = 0;
		bool bHoldsSilence = false;
	};

	// ── The capture in flight (MCPPoseCapture_Deferred.cpp) ─────────────────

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

	/** The PIE game viewport (GEngine->GameViewport) as it is right now. */
	FViewportState ReadViewportState();

	/** {x, y}. */
	TSharedPtr<FJsonObject> SizeJson(const FIntPoint& Size);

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

		// ── Render path (see "RENDER PATHS" in MCPAutomationCommands_PoseCapture.cpp) ──
		/** What the caller asked for: "auto", "window" or "offscreen". */
		FString RenderRequested = TEXT("auto");
		/** The path in use now. */
		bool bOffscreen = false;
		/** render:auto switched from the window to the offscreen path mid-capture. */
		bool bSwitchedToOffscreen = false;
		bool bRequireUi = false;
		bool bHasRequestedSize = false;
		FIntPoint RequestedSize = FIntPoint::ZeroValue;
		FString OffscreenSizeSource;
		/** The offscreen render, while the offscreen path is in use. */
		TUniquePtr<FOffscreenRender> Offscreen;
	};

	/**
	 * Start (or switch to) the offscreen path for a capture: resolve its size (the
	 * request; else the viewport while usable; else its last usable size this session;
	 * else the Play settings' new-window size; else 1280 x 720) and allocate the target.
	 * False with OutProblem when it cannot run.
	 */
	bool BeginOffscreen(FPendingCapture& Pending, const FRig& R, const FViewportState& Viewport, FString& OutProblem);

	/**
	 * The deferred half of a capture, run from the core ticker — after this engine
	 * tick's world tick AND viewport draw. True to be called again next frame, false
	 * when the capture is over (file written or failure reported).
	 */
	bool TickPendingCapture(const TSharedRef<FPendingCapture>& Pending);
}

// Defined in MCPAutomationCommands.cpp: PrintWindow grab of the PIE game viewport.
// Writes nothing (and says why) when the window is minimized or the image would be
// smaller than MinDimension on a side.
bool MCPCaptureGameViewportToFile(const FString& FullPath, int32 MinDimension, FIntPoint& OutSize, FString& OutProblem);
