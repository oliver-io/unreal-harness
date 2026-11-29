#pragma once

// Internal to the navigation_* implementation — shared by
//   MCPNavigationCommands.cpp          (dispatch, world resolution, navigation_inspect)
//   MCPNavigationCommands_Queries.cpp  (navigation_project_point, navigation_find_path)
// The engine facts both rely on are at the top of MCPNavigationCommands.cpp.

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

class UWorld;

namespace MCPNavigation
{
	/** {x, y, z}. */
	TSharedPtr<FJsonObject> VecJson(const FVector& V);

	/**
	 * The world a query runs in. `world`: "auto" (default) = a running PIE world if
	 * there is one, else the editor world; "editor"; "pie".
	 *
	 * A PIE session can hold several worlds (a dedicated server and its clients), and
	 * navigation normally exists only where the game's authority runs. Among the PIE
	 * worlds the choice is: one that has nav data AND is not a network client; else any
	 * that has nav data; else the first. Null + OutError when there is no such world.
	 */
	UWorld* ResolveWorld(const TSharedPtr<FJsonObject>& Params, FString& OutWorldType, TSharedPtr<FJsonObject>& OutError);

	/** Adds world_type, world_name, map and net_mode — which world answered. */
	void DescribeWorld(const TSharedPtr<FJsonObject>& Result, const UWorld* World, const FString& WorldType);
}
