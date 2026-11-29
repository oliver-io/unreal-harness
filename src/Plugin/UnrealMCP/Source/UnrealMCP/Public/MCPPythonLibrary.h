#pragma once

#include "CoreMinimal.h"
#include "Kismet/BlueprintFunctionLibrary.h"
#include "Templates/SubclassOf.h"
#include "MCPPythonLibrary.generated.h"

class AActor;
class UWorld;

/**
 * Script-facing helpers for code run through `editor_python_run`.
 *
 * Editor Python reaches the EDITOR world easily (`unreal.EditorLevelLibrary`,
 * `UnrealEditorSubsystem.get_editor_world()`), but has no way to name the world
 * the running game lives in, and no reflected function that spawns an actor into
 * a given world. These two functions fill exactly that gap. They are reflected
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
};
