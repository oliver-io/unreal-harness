#include "MCPPythonLibrary.h"

#include "Commands/MCPPieInput_Internal.h"
#include "Components/Widget.h"
#include "Engine/Engine.h"
#include "Engine/EngineBaseTypes.h"
#include "Engine/World.h"
#include "GameFramework/Actor.h"
#include "Layout/Geometry.h"
#include "Slate/SceneViewport.h"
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
