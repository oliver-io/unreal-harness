#pragma once

#include "CoreMinimal.h"
#include "Json.h"

/**
 * Landscape commands for MCP. Inspection (GAPS #13) plus a bounded authoring pair
 * (create a component-bearing landscape from a height grid, delete one safely).
 * Sculpting and painting by brush stay with the editor's Landscape mode.
 *
 * Implementation split across 4 .cpp files — see MCPLandscapeCommands.cpp header for the map.
 *
 * Commands:
 *   - landscape_inspect       : enumerate ALandscapeProxy actors in the editor
 *                               world + core properties (component/subsection
 *                               sizing, material, transform, quad extent).
 *   - landscape_list_layers   : list a landscape's paint (target) layers and
 *                               whether each has a LayerInfo object assigned.
 *   - landscape_read_heightmap: bounded summary of a landscape's heightmap
 *                               (region + height statistics), with an optional
 *                               small inline sample grid or a raw .r16 export to
 *                               disk. Never dumps a full grid inline. Editor-only
 *                               (WITH_EDITOR); returns a clean error otherwise.
 *   - landscape_create_from_heightmap : spawn an ALandscape in the editor world's
 *                               current level and import a uint16 height grid
 *                               (ALandscapeProxy::Import — the editor's own "New
 *                               Landscape → Import" path), with optional
 *                               visibility (hole) and paint-layer weight grids.
 *                               Dry-run supported. Editor-only.
 *   - landscape_delete        : destroy a landscape created by Import (the
 *                               ALandscape, its streaming proxies and its spline
 *                               actors). Refuses a proxy whose LandscapeGuid is
 *                               invalid — deleting one arms the delayed
 *                               ULandscapeSubsystem::Tick crash (docs/BUGS.md
 *                               "Bare ALandscape spawn+delete"). Dry-run supported.
 */
class FMCPLandscapeCommands
{
public:
	FMCPLandscapeCommands() = default;

	TSharedPtr<FJsonObject> HandleCommand(const FString& CommandType, const TSharedPtr<FJsonObject>& Params);

private:
	TSharedPtr<FJsonObject> HandleInspect(const TSharedPtr<FJsonObject>& Params);
	TSharedPtr<FJsonObject> HandleListLayers(const TSharedPtr<FJsonObject>& Params);
	TSharedPtr<FJsonObject> HandleReadHeightmap(const TSharedPtr<FJsonObject>& Params);

	// MCPLandscapeCommands_Create.cpp
	TSharedPtr<FJsonObject> HandleCreateFromHeightmap(const TSharedPtr<FJsonObject>& Params);

	// MCPLandscapeCommands_Delete.cpp
	TSharedPtr<FJsonObject> HandleDelete(const TSharedPtr<FJsonObject>& Params);
};
