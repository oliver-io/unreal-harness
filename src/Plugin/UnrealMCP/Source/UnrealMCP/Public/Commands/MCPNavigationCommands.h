#pragma once

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"

/**
 * MCP command handler for navigation queries — read-only, in the editor world OR a
 * running PIE world, straight against the world's own navigation system instance:
 *
 *   - navigation_inspect        : is there navigation here? nav data actors (agent,
 *                                 bounds, tile count), bounds volumes, build state.
 *   - navigation_project_point  : project points onto the navmesh (batch).
 *   - navigation_find_path      : path between two points — complete / partial / none,
 *                                 length, cost, the path points.
 *
 * Why these exist as C++ commands: the only route to them from Python is the
 * reflected Blueprint library (`unreal.NavigationSystemV1.*`), every function of
 * which is STATIC. While PIE runs the editor hooks script execution
 * (UEditorEngine::OnScriptExecutionStart, PlayLevel.cpp) and asks the call's context
 * object — for a static call, the class default object — for its world, which raises
 * an engine ensure and a crash-report window. Here the world is resolved first and
 * the queries are made on that world's UNavigationSystemV1 instance.
 */
class UNREALMCP_API FMCPNavigationCommands
{
public:
	TSharedPtr<FJsonObject> HandleCommand(const FString& CommandType, const TSharedPtr<FJsonObject>& Params);

private:
	TSharedPtr<FJsonObject> HandleInspect(const TSharedPtr<FJsonObject>& Params);
	TSharedPtr<FJsonObject> HandleProjectPoint(const TSharedPtr<FJsonObject>& Params);
	TSharedPtr<FJsonObject> HandleFindPath(const TSharedPtr<FJsonObject>& Params);
};
