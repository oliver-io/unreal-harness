#pragma once

#include "CoreMinimal.h"
#include "Kismet/BlueprintFunctionLibrary.h"
#include "Templates/SubclassOf.h"
#include "MCPPythonLibrary.generated.h"

class AActor;
class UTextureRenderTarget2D;
class UWidget;
class UWorld;

/**
 * Where a UMG widget was last laid out on screen, read in C++ (GAP-115).
 *
 * Returned by UMCPPythonLibrary::GetWidgetGeometry. Every field is a reflected
 * plain value, so Python reads them directly (`r.laid_out`, `r.viewport_center`)
 * — no FGeometry ever crosses into Python. FGeometry is a USTRUCT with no
 * UPROPERTY members (Layout/Geometry.h): Python can only hold it opaquely and
 * read it back through SlateLibrary round-trips, and in a consumer project's
 * verification passes every such read came back as a zero rect — also for a
 * ScrollBox that was on screen and scrolled by pie_send_mouse in the same
 * session — while C++ reads of the same accessor on on-screen widgets were
 * non-zero.
 */
USTRUCT(BlueprintType)
struct UNREALMCP_API FMCPWidgetGeometry
{
	GENERATED_BODY()

	/** The widget has a live Slate widget (it was constructed for display). */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	bool bHasSlateWidget = false;

	/** Slate has laid it out: the last tick/paint gave it a non-zero local size. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	bool bLaidOut = false;

	/** Size in the widget's own (unscaled) space, from the last tick/paint geometry. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FVector2D LocalSize = FVector2D::ZeroVector;

	/** Desired size from the last layout prepass. Non-zero with LocalSize zero = measured but never painted. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FVector2D DesiredSize = FVector2D::ZeroVector;

	/** Top-left in absolute desktop pixels — pie_send_mouse coordinate_space "screen". */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FVector2D ScreenPosition = FVector2D::ZeroVector;

	/** Size in absolute desktop pixels. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FVector2D ScreenSize = FVector2D::ZeroVector;

	/** A PIE game viewport exists, so the Viewport* fields are filled. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	bool bHasPieViewport = false;

	/** Top-left in PIE game-viewport pixels — pie_send_mouse coordinate_space "viewport" (the default). */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FVector2D ViewportPosition = FVector2D::ZeroVector;

	/** Size in PIE game-viewport pixels. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FVector2D ViewportSize = FVector2D::ZeroVector;

	/** Centre in PIE game-viewport pixels: the point to hand pie_send_mouse to hit this widget. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FVector2D ViewportCenter = FVector2D::ZeroVector;

	/** ViewportCenter lies inside the game viewport ([0, width) x [0, height)), so pie_send_mouse accepts it. */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	bool bCenterInViewport = false;

	/** Why a field is empty (no widget, not constructed, not laid out yet, no PIE viewport), or "". */
	UPROPERTY(BlueprintReadOnly, Category = "MCP|Python")
	FString Note;
};

/**
 * Script-facing helpers for code run through `editor_python_run`.
 *
 * Editor Python reaches the EDITOR world easily (`unreal.EditorLevelLibrary`,
 * `UnrealEditorSubsystem.get_editor_world()`), but has no way to name the world
 * the running game lives in, and no reflected function that spawns an actor into
 * a given world. GetPieWorld / SpawnActorInPieWorld fill exactly that gap;
 * GetWidgetGeometry gives scripts on-screen UMG rects (GAP-115). They are reflected
 * (BlueprintCallable), so the engine's Python plugin exposes them as
 * `unreal.MCPPythonLibrary.get_pie_world()` /
 * `unreal.MCPPythonLibrary.spawn_actor_in_pie_world(...)`; `editor_python_run`
 * additionally pre-defines `mcp_pie_world()` and `mcp_pie_spawn_actor(...)` in
 * every script's namespace (MCPPythonRunner.cpp).
 */
UCLASS()
class UNREALMCP_API UMCPPythonLibrary : public UBlueprintFunctionLibrary
{
	GENERATED_BODY()

public:
	/**
	 * The authoritative Play-In-Editor game world: the standalone world, or the
	 * listen / dedicated server world of a networked session hosted in this editor
	 * process. Never a client world. Null when PIE is not running.
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static UWorld* GetPieWorld();

	/**
	 * Spawn an actor into the authoritative PIE world (see GetPieWorld). Returns
	 * null when PIE is not running, the class is null/abstract, or the spawn fails.
	 * The actor is spawned regardless of collision at the spawn point.
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static AActor* SpawnActorInPieWorld(TSubclassOf<AActor> ActorClass, FVector Location, FRotator Rotation);

	/**
	 * Where a UMG widget was last laid out: its cached (tick-space) geometry read in
	 * C++ and returned as plain reflected values — desktop pixels, plus PIE
	 * game-viewport pixels that pie_send_mouse takes as-is. Use this instead of
	 * `widget.get_cached_geometry()` + `unreal.SlateLibrary.*` from Python (GAP-115).
	 * Never fails: an empty result carries the reason in Note.
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static FMCPWidgetGeometry GetWidgetGeometry(UWidget* Widget);

	/**
	 * Rename Object to NewName inside its current outer — Python's `obj.rename(name)`
	 * without the crash (GAP-133). UObject::Rename stops the editor with a FATAL error
	 * when NewName is already taken in the outer (Obj.cpp, "Renaming an object … on top
	 * of an existing object is not allowed"), and a DELETED actor still takes its name
	 * until garbage collection frees it — which the editor's undo history can postpone
	 * indefinitely. This checks first (StaticFindObjectFast in the outer, then the
	 * engine's own UObject::Rename(REN_Test) probe) and refuses instead.
	 * Returns "" when the object now has NewName (or already had exactly it); otherwise
	 * why it was refused — nothing was changed. Same rename flags as Python's rename().
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static FString RenameObjectChecked(UObject* Object, const FString& NewName);

	/**
	 * Every Stride-th pixel of an 8-bit render target, as text: pixels 0, Stride, 2*Stride, ...
	 * of the row-major pixel array (top row first), six lower-case hex digits each — red,
	 * green, blue ("rrggbb"), alpha left out. `bytes.fromhex(text)` gives Python the samples.
	 *
	 * The read is `unreal.RenderingLibrary.read_render_target(world, rt)`'s own (GAP-137):
	 * FRenderTarget::ReadPixels over the whole target with default flags, so sample k here is
	 * element k*Stride of that call's result. The difference is what crosses into Python:
	 * that call hands over one colour object per pixel (921,600 for a 1280x720 target), this
	 * one a single string holding only the samples asked for — for a script that looks at a
	 * subset of the pixels many times (exposure metering, coverage checks).
	 *
	 * Refused, with a text starting "error: " and nothing read: no render target, Stride < 1,
	 * a target whose pixel format is not PF_B8G8R8A8 (RTF_RGBA8 / RTF_RGBA8_SRGB), no render
	 * resource yet, or a failed read. Hex digits never spell "error", so the prefix is unambiguous.
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static FString ReadRenderTargetSamplesHex(UTextureRenderTarget2D* RenderTarget, int32 Stride);
};
