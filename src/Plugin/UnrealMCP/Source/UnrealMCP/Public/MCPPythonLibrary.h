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

	/**
	 * Have the engine bring every streamed texture / mesh to the mips it currently wants, and
	 * wait for that — at most TimeLimitSeconds. Returns how many are STILL IN FLIGHT when it
	 * comes back: 0 = everything asked for is resident (GAP-139).
	 *
	 * This is the engine's own "wait for streaming" step (IStreamingManager::Get()
	 * .StreamAllResources — the automation framework's FStreamAllResourcesLatentCommand and
	 * UEngine::PerformanceCapture call the same): flush the render thread, update streaming
	 * for ALL assets (not the per-frame subset), then block until no asset's requested mips
	 * differ from its resident mips, or the limit passes. Mip fading is off for those updates
	 * and put back. Each call writes one "Blocking on texture streaming: N ms (K still in
	 * flight)" line to LogContentStreaming when it waited at all.
	 *
	 * For a script that would otherwise sleep a fixed time after asking for textures
	 * (prestream, forced full load, a level just opened) before rendering: call it until it
	 * answers 0 a few times in a row — the streamer decides what it wants over several frames,
	 * so one 0 right after the request is not proof.
	 *
	 * TimeLimitSeconds is clamped to 0.01 .. 30: the engine reads 0 as "use the map-load limit"
	 * (5 s by default, [TextureStreaming] LoadMapTimeLimit), and the game thread — the whole
	 * editor — is blocked for the wait, so a single call stays short of a tool-call timeout.
	 *
	 * Returns -1 and waits for nothing when there is no engine, when it is not called on the
	 * game thread, or while asset streaming is suspended (the engine's wait loop would trip an
	 * ensure there).
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static int32 StreamAllResources(float TimeLimitSeconds);

	/**
	 * `unreal.RenderingLibrary.export_render_target(world, rt, path, name)` for an 8-bit target, with the
	 * PNG encoding and the file write moved off the game thread (GAP-143).
	 *
	 * On the game thread, before it returns: the pixels are read with the engine exporter's own read
	 * (FImageUtils::GetRenderTargetImage — it waits for the renders queued so far, as the engine export
	 * does), so the picture is the target AS IT IS AT THIS CALL; whatever is rendered into it afterwards
	 * is not in the file. On a worker thread, afterwards: the engine exporter's own encoder call
	 * (FImageUtils::CompressImage, "PNG", default quality) on those pixels, written to
	 * `<FileName>.part` beside the destination and then renamed onto it.
	 *
	 * So a file with the final name is always a complete PNG: it appears in one step, when its last
	 * byte is on disk. A file of that name from before is deleted before this call returns (the engine
	 * export truncates it at the same moment), so a reader never takes an old picture for the new one.
	 *
	 * The bytes are the engine export's PNG stream, byte for byte. The engine's file is longer: it
	 * writes the encoder buffer's ALLOCATED size, not its used size (ImageUtils.cpp,
	 * ExportRenderTarget2DAsPNG: `CompressedData.GetAllocatedSize()`), so every file it writes carries
	 * unused heap bytes after the PNG's end chunk. This one ends at the end chunk.
	 *
	 * Returns "" when the export is queued. Otherwise a text starting "error: " and NOTHING is queued or
	 * deleted: no render target, an empty file name, a path the engine rejects, a pixel format other
	 * than PF_B8G8R8A8 (RTF_RGBA8 / RTF_RGBA8_SRGB — the engine writes EXR for RTF_RGBA16f, that stays
	 * with the engine call), no render resource, a failed read, an old file that cannot be deleted, not
	 * the game thread. A failure AFTER the return (encode, write, rename) is reported by
	 * WaitRenderTargetExports — call it before reading the files.
	 *
	 * At most four exports are in flight: a fifth call first waits for one to finish (the pixels of a
	 * queued picture stay in memory until it is written). Exporting to a destination that is still in
	 * flight waits for that one first.
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static FString ExportRenderTargetPngAsync(UTextureRenderTarget2D* RenderTarget, const FString& FilePath, const FString& FileName);

	/**
	 * Wait until every export queued by ExportRenderTargetPngAsync is on disk under its final name — at
	 * most TimeLimitSeconds (clamped to 0 .. 120; 0 = only report). The completion signal of the queue.
	 *
	 * Returns "" when nothing is in flight and nothing failed since the last call. Otherwise a text
	 * starting "error: " that names every destination that failed since the last call (each is reported
	 * once; its file does not exist) and, if the limit passed, how many are still in flight and which.
	 */
	UFUNCTION(BlueprintCallable, Category = "MCP|Python")
	static FString WaitRenderTargetExports(float TimeLimitSeconds);
};
