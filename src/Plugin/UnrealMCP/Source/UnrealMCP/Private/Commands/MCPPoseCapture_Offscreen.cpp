// pie_capture_from_pose — the OFFSCREEN render path. Satellite of
// MCPAutomationCommands_PoseCapture.cpp (the handler and its deferred grab, which decide
// when this path is used); declared in MCPPoseCapture_Internal.h.
//
// WHAT IT DOES
//   Draws the PIE game viewport client's whole frame — the player's scene view with the
//   game's post-processing and scene view extensions, the HUD canvas (AHUD::PostRender)
//   and the debug canvas — into an offscreen render target of a chosen size, and reads it
//   back. This is the engine's own high-resolution-screenshot technique
//   (FViewport::HighResScreenshot: a FDummyViewport handed to ViewportClient->Draw), run
//   once per engine frame from the capture's deferred tick. It needs no visible, focused or
//   even un-minimized window: a minimized PIE window keeps ticking but draws into a viewport
//   of about one pixel (GAP-100), and a window on another virtual desktop is cloaked.
//
// WHAT IT DOES NOT DRAW
//   The Slate / UMG layer. UMG widgets are not drawn by the viewport client: they are Slate
//   widgets composited over the viewport inside the window (SGameLayerManager), and their
//   layout and DPI scale are derived from the LIVE scene viewport's size
//   (SGameLayerManager::GetGameViewportDPIScale, SGameLayerManager.cpp:459-481) — about one
//   pixel while the window is minimized. Callers are told (`ui_layer_included:false`), and
//   `require_ui:true` refuses the offscreen path instead.
//
// THE REAL VIEWPORT WHILE IT RUNS
//   The player's view state (temporal AA / TSR history, exposure) is shared by every draw of
//   that player. The real, minimized viewport would draw it at ~1 x 1 between the offscreen
//   draws and reset that history every frame, so for the duration of an offscreen capture
//   the real viewport client's world rendering is switched off
//   (UGameViewportClient::bDisableWorldRendering, GameViewportClient.cpp:1883/1967) and
//   switched back to the game's own value around each offscreen draw and when the capture
//   ends. Overlapping captures share one switch (reference-counted).
//
// ENGINE FACTS THIS RELIES ON (UE 5.7 source, read before writing this file)
//   - Runtime/Engine/Private/UnrealClient.cpp:1503-1600 FViewport::HighResScreenshot —
//       new FDummyViewport(ViewportClient); SizeX/SizeY set; BeginInitResource;
//       FCanvas Canvas(DummyViewport, NULL, World, FeatureLevel); ViewportClient->Draw(
//       DummyViewport, &Canvas); Canvas.Flush_GameThread(); the debug canvas flushed with
//       Allow_DeleteOnRender; ReadPixels through GetViewportScreenShot; BeginReleaseResource,
//       FlushRenderingCommands, delete.
//   - Runtime/Engine/Public/DummyViewport.h — FDummyViewport (ENGINE_API ctor/dtor/InitRHI):
//       Begin/EndRenderFrame are no-ops, the render target is a RenderTargetable texture of
//       SizeX x SizeY, PF_A2B10G10R10 when scene HDR is off (UnrealClient.cpp:2685-2696).
//       FViewport::SizeX/SizeY are protected and FRenderResource is a protected base, hence
//       the small subclass below.
//   - Runtime/Engine/Private/UnrealClient.cpp:2123 FViewport::UpdateViewportRHI would create
//       a swap chain for GetWindow() (null here) — so SetInitialSize is NOT used to size it.
//   - Runtime/Engine/Private/GameViewportClient.cpp:1411 UGameViewportClient::Draw(FViewport*
//       InViewport, FCanvas*) — sizes, the scene view family and the canvases all come from
//       InViewport; :1815 appends every drawn view to World->CachedViewInfoRenderedLastFrame
//       (what the pose is verified against — only the records THIS draw appended count).
//   - Editor/UnrealEd/Public/Editor.h:658/666 SetPlayInEditorWorld / RestoreEditorWorld —
//       the editor draws the PIE viewport with the play world as GWorld (EditorEngine.cpp
//       :2428-2436); the offscreen draw does the same.

#include "MCPPoseCapture_Internal.h"

#include "DummyViewport.h"
#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/GameViewportClient.h"
#include "Engine/World.h"
#include "CanvasTypes.h"
#include "ImageUtils.h"
#include "Misc/FileHelper.h"
#include "RenderingThread.h"
#include "RenderResource.h"
#include "UnrealClient.h"

namespace MCPPoseCapture
{
	/** A FDummyViewport of a given size (its size fields and render-resource base are protected). */
	class FOffscreenTargetViewport final : public FDummyViewport
	{
	public:
		FOffscreenTargetViewport(FViewportClient* InClient, const FIntPoint& Size)
			: FDummyViewport(InClient)
		{
			// Set after construction, exactly as FViewport::HighResScreenshot does.
			SizeX = static_cast<uint32>(Size.X);
			SizeY = static_cast<uint32>(Size.Y);
			SetPlayInEditorViewport(true);
		}

		void InitTarget() { BeginInitResource(this); }
		void ReleaseTarget() { BeginReleaseResource(this); }
	};

	namespace
	{
		/** One switch for every offscreen capture in flight (they can overlap briefly). */
		struct FWorldRenderingSwitch
		{
			int32 Holders = 0;
			TWeakObjectPtr<UGameViewportClient> Client;
			/** The game's own value, restored when the last holder lets go. */
			bool bOriginal = false;
		};

		FWorldRenderingSwitch& WorldRenderingSwitch()
		{
			static FWorldRenderingSwitch Instance;
			return Instance;
		}

		void AcquireSilence(UGameViewportClient* Client)
		{
			FWorldRenderingSwitch& S = WorldRenderingSwitch();
			if (S.Holders > 0 && S.Client.Get() != Client)
			{
				// A different client (a new PIE session): the old one is gone or not ours to touch.
				S.Holders = 0;
			}
			if (S.Holders == 0)
			{
				S.Client = Client;
				S.bOriginal = Client->bDisableWorldRendering != 0;
				Client->bDisableWorldRendering = true;
			}
			++S.Holders;
		}

		void ReleaseSilence()
		{
			FWorldRenderingSwitch& S = WorldRenderingSwitch();
			if (S.Holders <= 0)
			{
				return;
			}
			if (--S.Holders == 0)
			{
				if (UGameViewportClient* Client = S.Client.Get())
				{
					Client->bDisableWorldRendering = S.bOriginal;
				}
				S.Client.Reset();
			}
		}
	}

	FOffscreenRender::~FOffscreenRender()
	{
		Release();
	}

	bool FOffscreenRender::Begin(UGameViewportClient* InClient, const FIntPoint& InSize, FString& OutProblem)
	{
		OutProblem.Reset();
		if (Target)
		{
			return true;
		}
		if (!InClient || !InClient->GetWorld())
		{
			OutProblem = TEXT("the PIE session has no game viewport client to draw");
			return false;
		}
		if (InSize.X < MinUsableViewportPixels || InSize.Y < MinUsableViewportPixels ||
			InSize.X > MaxOffscreenPixels || InSize.Y > MaxOffscreenPixels)
		{
			OutProblem = FString::Printf(TEXT("the offscreen size %d x %d is outside %d..%d pixels per side"),
				InSize.X, InSize.Y, MinUsableViewportPixels, MaxOffscreenPixels);
			return false;
		}
		Client = InClient;
		Size = InSize;
		Target = new FOffscreenTargetViewport(InClient, InSize);
		Target->InitTarget();
		AcquireSilence(InClient);
		bHoldsSilence = true;
		DrawCount = 0;
		return true;
	}

	bool FOffscreenRender::Draw(int32& OutFirstViewRecord, FString& OutProblem)
	{
		OutProblem.Reset();
		OutFirstViewRecord = 0;
		UGameViewportClient* GameClient = Client.Get();
		UWorld* World = GameClient ? GameClient->GetWorld() : nullptr;
		if (!Target || !GameClient || !World)
		{
			OutProblem = TEXT("the PIE game viewport client went away");
			return false;
		}

		OutFirstViewRecord = World->CachedViewInfoRenderedLastFrame.Num();

		// The game's own world-rendering value for this draw (it may legitimately have
		// switched world rendering off — then the offscreen frame shows that too).
		const bool bSilenced = GameClient->bDisableWorldRendering != 0;
		GameClient->bDisableWorldRendering = WorldRenderingSwitch().Holders > 0 ? WorldRenderingSwitch().bOriginal : bSilenced;

		UWorld* OldGWorld = SetPlayInEditorWorld(World);
		{
			FCanvas Canvas(Target, nullptr, World, World->GetFeatureLevel());
			GameClient->Draw(Target, &Canvas);
			Canvas.Flush_GameThread();
		}
		if (FCanvas* DebugCanvas = Target->GetDebugCanvas())
		{
			DebugCanvas->SetAllowedModes(FCanvas::Allow_DeleteOnRender);
			DebugCanvas->Flush_GameThread(true);
		}
		RestoreEditorWorld(OldGWorld);

		GameClient->bDisableWorldRendering = bSilenced;
		++DrawCount;
		return true;
	}

	bool FOffscreenRender::SaveToPng(const FString& FullPath, FIntPoint& OutSize, FString& OutProblem)
	{
		OutProblem.Reset();
		OutSize = Size;
		if (!Target || DrawCount == 0)
		{
			OutProblem = TEXT("nothing was drawn offscreen");
			return false;
		}
		FlushRenderingCommands();
		TArray<FColor> Pixels;
		if (!Target->ReadPixels(Pixels, FReadSurfaceDataFlags(RCM_UNorm, CubeFace_MAX)) ||
			Pixels.Num() != Size.X * Size.Y)
		{
			OutProblem = FString::Printf(TEXT("the offscreen render target could not be read back (%d of %d pixels)"),
				Pixels.Num(), Size.X * Size.Y);
			return false;
		}
		// FColor is BGRA in memory and PNGCompressImageArray consumes BGRA — no R/B swap
		// (same as the window grab); the target's alpha is not coverage, force it opaque.
		for (FColor& Px : Pixels)
		{
			Px.A = 255;
		}
		TArray64<uint8> PngData;
		FImageUtils::PNGCompressImageArray(Size.X, Size.Y, Pixels, PngData);
		if (!FFileHelper::SaveArrayToFile(MakeArrayView(PngData.GetData(), PngData.Num()), *FullPath))
		{
			OutProblem = TEXT("the image file could not be written");
			return false;
		}
		return true;
	}

	void FOffscreenRender::Release()
	{
		if (Target)
		{
			Target->ReleaseTarget();
			FlushRenderingCommands();
			delete Target;
			Target = nullptr;
		}
		if (bHoldsSilence)
		{
			bHoldsSilence = false;
			ReleaseSilence();
		}
		Client.Reset();
	}
}
