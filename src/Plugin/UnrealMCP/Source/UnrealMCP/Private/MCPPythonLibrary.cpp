#include "MCPPythonLibrary.h"

#include "Commands/MCPPieInput_Internal.h"
#include "Components/Widget.h"
#include "ContentStreaming.h"
#include "Engine/Engine.h"
#include "Engine/EngineBaseTypes.h"
#include "Engine/TextureRenderTarget2D.h"
#include "Engine/World.h"
#include "GameFramework/Actor.h"
#include "Layout/Geometry.h"
#include "RenderAssetUpdate.h"
#include "Slate/SceneViewport.h"
#include "TextureResource.h"
#include "UnrealClient.h"
#include "Widgets/SWidget.h"

// Engine references (UE 5.7), read before writing this file:
//   - Runtime/Engine/Classes/Engine/Engine.h: `const TIndirectArray<FWorldContext>& GetWorldContexts() const`.
//   - Runtime/Engine/Classes/Engine/World.h: `ENetMode GetNetMode() const`,
//     `AActor* SpawnActor(UClass* Class, FVector const* Location, FRotator const* Rotation,
//      const FActorSpawnParameters& SpawnParameters)`.
//   - Plugins/Experimental/PythonScriptPlugin/.../PyGenUtil.cpp, IsScriptExposedFunction: a
//     BlueprintCallable UFUNCTION without BlueprintInternalUseOnly is exposed to Python — which is
//     why UGameplayStatics::BeginDeferredActorSpawnFromClass (InternalUseOnly) is NOT, and a script
//     had no spawn-into-world call of its own.
//   - Runtime/UMG/Private/Components/Widget.cpp: `UWidget::GetCachedGeometry()` ==
//     `GetTickSpaceGeometry()` == `GetCachedWidget()->GetTickSpaceGeometry()`, or the NULL widget's
//     (all-zero) geometry when the UWidget has no Slate widget; `GetCachedWidget()` is public UMG_API.
//   - Runtime/SlateCore/Private/Widgets/SWidget.cpp: `GetTickSpaceGeometry()` returns
//     `PersistentState.DesktopGeometry`, written in `SWidget::Paint` (AllottedGeometry + the
//     window-to-desktop transform) — absolute DESKTOP pixels, set once the widget has been painted.
//   - Runtime/SlateCore/Public/Layout/Geometry.h: FGeometry is a USTRUCT with no UPROPERTY members;
//     `GetLocalSize()` / `GetAbsolutePosition()` / `GetAbsoluteSize()` (FDeprecateVector2DResult).
//   - pie_send_mouse (Commands/MCPPieInput_Mouse.cpp) maps viewport pixels to desktop pixels as
//     `ViewportWidget.TickSpaceGeometry.AbsPos + (x / SizeXY.X * AbsSize.X, y / SizeXY.Y * AbsSize.Y)`;
//     GetWidgetGeometry applies the exact inverse, so its viewport fields round-trip through that tool.

UWorld* UMCPPythonLibrary::GetPieWorld()
{
	if (!GEngine)
	{
		return nullptr;
	}
	for (const FWorldContext& Context : GEngine->GetWorldContexts())
	{
		UWorld* Candidate = Context.World();
		if (Context.WorldType != EWorldType::PIE || !Candidate)
		{
			continue;
		}
		// The world with authority; a client world of the same session is skipped.
		const ENetMode NetMode = Candidate->GetNetMode();
		if (NetMode == NM_Standalone || NetMode == NM_ListenServer || NetMode == NM_DedicatedServer)
		{
			return Candidate;
		}
	}
	return nullptr;
}

AActor* UMCPPythonLibrary::SpawnActorInPieWorld(TSubclassOf<AActor> ActorClass, FVector Location, FRotator Rotation)
{
	UWorld* World = GetPieWorld();
	UClass* Class = ActorClass.Get();
	if (!World || !Class || Class->HasAnyClassFlags(CLASS_Abstract))
	{
		return nullptr;
	}
	FActorSpawnParameters SpawnParams;
	SpawnParams.SpawnCollisionHandlingOverride = ESpawnActorCollisionHandlingMethod::AlwaysSpawn;
	return World->SpawnActor(Class, &Location, &Rotation, SpawnParams);
}

FMCPWidgetGeometry UMCPPythonLibrary::GetWidgetGeometry(UWidget* Widget)
{
	FMCPWidgetGeometry Out;
	if (!Widget)
	{
		Out.Note = TEXT("no widget (None was passed)");
		return Out;
	}

	const TSharedPtr<SWidget> Slate = Widget->GetCachedWidget();
	if (!Slate.IsValid())
	{
		Out.Note = TEXT("the widget has no Slate widget: it was never constructed for display (not in the viewport or in a displayed parent), or its Slate resources were released");
		return Out;
	}
	Out.bHasSlateWidget = true;
	Out.DesiredSize = FVector2D(Slate->GetDesiredSize());

	const FGeometry& Geometry = Slate->GetTickSpaceGeometry();
	Out.LocalSize = FVector2D(Geometry.GetLocalSize());
	Out.ScreenPosition = FVector2D(Geometry.GetAbsolutePosition());
	Out.ScreenSize = FVector2D(Geometry.GetAbsoluteSize());
	Out.bLaidOut = Out.LocalSize.X > 0.0 && Out.LocalSize.Y > 0.0;

	MCPPieInput::Internal::FPieViewport Pie;
	if (MCPPieInput::Internal::FindPieViewport(Pie) && Pie.HasSlateViewport())
	{
		const FGeometry& ViewportGeometry = Pie.Widget->GetTickSpaceGeometry();
		const FVector2D ViewportAbsPos = FVector2D(ViewportGeometry.GetAbsolutePosition());
		const FVector2D ViewportAbsSize = FVector2D(ViewportGeometry.GetAbsoluteSize());
		const FIntPoint ViewportPixels = Pie.SceneViewport->GetSizeXY();
		if (ViewportPixels.X > 0 && ViewportPixels.Y > 0 && ViewportAbsSize.X > 0.0 && ViewportAbsSize.Y > 0.0)
		{
			// Desktop pixels -> game-viewport pixels: the inverse of pie_send_mouse's mapping.
			const FVector2D PixelsPerDesktop(ViewportPixels.X / ViewportAbsSize.X, ViewportPixels.Y / ViewportAbsSize.Y);
			Out.bHasPieViewport = true;
			Out.ViewportPosition = (Out.ScreenPosition - ViewportAbsPos) * PixelsPerDesktop;
			Out.ViewportSize = Out.ScreenSize * PixelsPerDesktop;
			Out.ViewportCenter = Out.ViewportPosition + Out.ViewportSize * 0.5;
			Out.bCenterInViewport = Out.bLaidOut
				&& Out.ViewportCenter.X >= 0.0 && Out.ViewportCenter.Y >= 0.0
				&& Out.ViewportCenter.X < ViewportPixels.X && Out.ViewportCenter.Y < ViewportPixels.Y;
		}
		else
		{
			Out.Note = TEXT("the PIE game viewport has no size yet (not laid out, or its window is minimized)");
		}
	}
	else
	{
		Out.Note = TEXT("no PIE game viewport: viewport_* fields are empty (screen_* are still desktop pixels)");
	}

	if (!Out.bLaidOut)
	{
		// Takes precedence over a viewport note: this is why every rect field is zero.
		Out.Note = Out.DesiredSize.X > 0.0 || Out.DesiredSize.Y > 0.0
			? TEXT("not laid out yet: Slate measured the widget (desired_size) but has not painted it — it is collapsed/hidden, clipped out, in a window that is not being painted (minimized), or was added this frame; wait a frame and read again")
			: TEXT("not laid out yet: Slate has not measured or painted the widget — it is collapsed/hidden or was added this frame; wait a frame and read again");
	}
	return Out;
}

// RenameObjectChecked (GAP-133). Engine references (UE 5.7), read before writing this:
//   - Runtime/CoreUObject/Private/UObject/Obj.cpp, UObject::Rename: looks the name up with
//     `StaticFindObject(nullptr, NewOuter ? NewOuter : GetOuter(), InName, ExactClass)`; a hit that
//     is not `this` returns false under REN_Test and is otherwise `UE_LOG(LogObj, Fatal, "Renaming an
//     object (%s) on top of an existing object (%s) is not allowed")` — the editor exits. The lookup
//     does not skip garbage, so a destroyed actor still in memory takes its name.
//   - Runtime/Engine/Private/Actor.cpp, AActor::Rename: every editor-side step (external package,
//     folder) is under `!bRenameTest`, and the level bookkeeping only runs when the outer changes —
//     REN_Test with the same outer changes nothing.
//   - Runtime/Engine/Private/LevelActor.cpp, UWorld::DestroyActor: does not rename the actor aside,
//     so its name stays taken until garbage collection; the editor's delete runs in a transaction, and
//     the undo buffer keeps the actor referenced.
//   - Plugins/Experimental/PythonScriptPlugin/.../PyWrapperObject.cpp, Rename: Python's
//     `obj.rename(name, outer)` calls `Rename(Name, Outer)` with REN_None — no REN_Test, no check.
//   - The editor's own checked renames do the same probe first: FBlueprintEditorUtils::RenameGraph
//     (`Graph->Rename(..., REN_Test)`) and ObjectTools::RenameSingleObject (`Object->Rename(..., REN_Test)`).
//   - Runtime/Core/Public/UObject/NameTypes.h: INVALID_OBJECTNAME_CHARACTERS, NAME_SIZE,
//     `FName::IsValidXName(const FString&, const FString& InvalidChars, FText* OutReason, ...)`.
FString UMCPPythonLibrary::RenameObjectChecked(UObject* Object, const FString& NewName)
{
	if (!Object)
	{
		return TEXT("no object was given (None)");
	}
	if (!IsValid(Object))
	{
		return FString::Printf(TEXT("%s is destroyed (garbage, waiting for garbage collection) and cannot be renamed; nothing was changed"),
			*Object->GetPathName());
	}
	if (NewName.IsEmpty())
	{
		return TEXT("the new name is empty; nothing was changed");
	}
	if (NewName.Len() >= NAME_SIZE)
	{
		return FString::Printf(TEXT("the new name is %d characters long; an object name must be shorter than %d; nothing was changed"),
			NewName.Len(), static_cast<int32>(NAME_SIZE));
	}
	FText InvalidReason;
	if (!FName::IsValidXName(NewName, INVALID_OBJECTNAME_CHARACTERS, &InvalidReason))
	{
		return FString::Printf(TEXT("'%s' is not a valid object name: %s; nothing was changed"), *NewName, *InvalidReason.ToString());
	}
	if (Object->GetName().Equals(NewName, ESearchCase::CaseSensitive))
	{
		return FString();
	}

	UObject* const Outer = Object->GetOuter();
	UObject* const Existing = StaticFindObjectFast(nullptr, Outer, FName(*NewName));
	if (Existing && Existing != Object)
	{
		const AActor* const ExistingActor = Cast<AActor>(Existing);
		const bool bDestroyed = !IsValid(Existing) || (ExistingActor && ExistingActor->IsActorBeingDestroyed());
		const FString State = bDestroyed
			? TEXT("it was destroyed but is still in memory: a deleted object keeps its name until garbage collection frees it, and the editor's undo history can keep a deleted actor alive indefinitely. To reuse this name, save and reload the level (that drops the old object), then rename")
			: TEXT("it is a live object; pick another name, or rename or delete that object first");
		return FString::Printf(
			TEXT("'%s' is already taken in %s by %s %s — %s. Renaming onto it would stop the editor with a fatal error (UObject::Rename: renaming an object on top of an existing object is not allowed); nothing was changed"),
			*NewName,
			Outer ? *Outer->GetPathName() : TEXT("(no outer)"),
			*Existing->GetClass()->GetName(),
			*Existing->GetPathName(),
			*State);
	}

	// The engine's own probe: the same lookup UObject::Rename makes, answered without the fatal error.
	if (!Object->Rename(*NewName, nullptr, REN_Test))
	{
		return FString::Printf(TEXT("the engine refused renaming %s to '%s' (UObject::Rename with REN_Test returned false); nothing was changed"),
			*Object->GetPathName(), *NewName);
	}
	if (!Object->Rename(*NewName, nullptr, REN_None))
	{
		return FString::Printf(TEXT("UObject::Rename(%s -> '%s') returned false"), *Object->GetPathName(), *NewName);
	}
	return FString();
}

// Engine references (UE 5.7), read before writing ReadRenderTargetSamplesHex:
//   - Runtime/Engine/Private/KismetRenderingLibrary.cpp:295-361 ReadRenderTargetHelper and :401-430
//     UKismetRenderingLibrary::ReadRenderTarget (Python's `unreal.RenderingLibrary.read_render_target`): for a
//     PF_B8G8R8A8 target the samples are exactly `RenderTarget->ReadPixels(OutLDRValues, FReadSurfaceDataFlags(),
//     FIntRect(0, 0, SizeX, SizeY))` on `(FRenderTarget*)TextureRenderTarget->GameThread_GetRenderTargetResource()`,
//     with `check(Num == SizeX * SizeY)`. The same call, flags and rectangle are used below.
//   - Runtime/Engine/Public/UnrealClient.h:102 `virtual bool FRenderTarget::ReadPixels(TArray<FColor>& OutImageData,
//     FReadSurfaceDataFlags InFlags = FReadSurfaceDataFlags(RCM_UNorm, CubeFace_MAX), FIntRect InSrcRect = ...)` — it
//     flushes the rendering commands itself, so renders queued before the call are in the pixels.
//   - Runtime/Engine/Classes/Engine/TextureRenderTarget.h:49 `FTextureRenderTargetResource*
//     GameThread_GetRenderTargetResource()`; TextureRenderTarget2D.h:208 `EPixelFormat GetFormat() const`.
//   - Runtime/Engine/Public/TextureResource.h:362 `class FTextureRenderTargetResource : public FTextureResource,
//     public FRenderTarget, public FDeferredUpdateResource`.
FString UMCPPythonLibrary::ReadRenderTargetSamplesHex(UTextureRenderTarget2D* RenderTarget, int32 Stride)
{
	if (!RenderTarget)
	{
		return TEXT("error: no render target was given (None)");
	}
	if (Stride < 1)
	{
		return FString::Printf(TEXT("error: stride is %d; it must be 1 or more"), Stride);
	}
	const EPixelFormat Format = RenderTarget->GetFormat();
	if (Format != PF_B8G8R8A8)
	{
		return FString::Printf(TEXT("error: %s has pixel format %s; only PF_B8G8R8A8 targets (RTF_RGBA8, RTF_RGBA8_SRGB) are read"),
			*RenderTarget->GetPathName(), GetPixelFormatString(Format));
	}
	FRenderTarget* const Target = RenderTarget->GameThread_GetRenderTargetResource();
	if (!Target)
	{
		return FString::Printf(TEXT("error: %s has no render resource (it has not been created or was released)"), *RenderTarget->GetPathName());
	}

	TArray<FColor> Pixels;
	const FIntRect WholeTarget(0, 0, RenderTarget->SizeX, RenderTarget->SizeY);
	if (!Target->ReadPixels(Pixels, FReadSurfaceDataFlags(), WholeTarget))
	{
		return FString::Printf(TEXT("error: reading the pixels of %s failed (FRenderTarget::ReadPixels returned false)"), *RenderTarget->GetPathName());
	}
	const int64 NumPixels = Pixels.Num();
	if (NumPixels != static_cast<int64>(RenderTarget->SizeX) * static_cast<int64>(RenderTarget->SizeY))
	{
		return FString::Printf(TEXT("error: %s is %d x %d but the read returned %lld pixels"),
			*RenderTarget->GetPathName(), RenderTarget->SizeX, RenderTarget->SizeY, NumPixels);
	}

	static const TCHAR HexDigits[] = TEXT("0123456789abcdef");
	const int64 NumSamples = (NumPixels + Stride - 1) / Stride;
	FString Hex;
	Hex.Reserve(static_cast<int32>(NumSamples * 6));
	for (int64 Index = 0; Index < NumPixels; Index += Stride)
	{
		const FColor& Pixel = Pixels[static_cast<int32>(Index)];
		Hex.AppendChar(HexDigits[Pixel.R >> 4]);
		Hex.AppendChar(HexDigits[Pixel.R & 15]);
		Hex.AppendChar(HexDigits[Pixel.G >> 4]);
		Hex.AppendChar(HexDigits[Pixel.G & 15]);
		Hex.AppendChar(HexDigits[Pixel.B >> 4]);
		Hex.AppendChar(HexDigits[Pixel.B & 15]);
	}
	return Hex;
}

int32 UMCPPythonLibrary::StreamAllResources(float TimeLimitSeconds)
{
	// IsAssetStreamingSuspended: FRenderAssetStreamingManager::BlockTillAllRequestsFinished loops on
	// `ensure(!IsAssetStreamingSuspended())` — asked while suspended it would log an ensure and
	// wait for nothing; refuse instead.
	if (!GEngine || !IsInGameThread() || IsAssetStreamingSuspended())
	{
		return -1;
	}
	// 0 means "the map-load limit" to the engine, not "do not wait"; and the wait blocks the
	// game thread, so it is kept well under a tool call's timeout.
	const float TimeLimit = FMath::Clamp(TimeLimitSeconds, 0.01f, 30.0f);
	return IStreamingManager::Get().StreamAllResources(TimeLimit);
}
