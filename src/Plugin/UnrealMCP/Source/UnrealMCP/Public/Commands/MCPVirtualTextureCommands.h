#pragma once

#include "CoreMinimal.h"
#include "Json.h"

/**
 * Runtime Virtual Texture commands for MCP: the asset, the volume that places it in a
 * level, and the landscape that draws into it. Everything is editor-world only.
 *
 * Implementation split across 2 .cpp files — see MCPVirtualTextureCommands.cpp header for the map.
 *
 * Commands:
 *   - rvt_create      : a new URuntimeVirtualTexture asset (saved). Dry-run supported.
 *   - rvt_inspect     : read-only. One asset's settings, and for the editor world every
 *                       RuntimeVirtualTextureVolume (asset, bounds, align actor) and every
 *                       landscape (its RuntimeVirtualTextures and Draw in Main Pass mode).
 *   - rvt_volume_fit  : spawn, or reuse, the ARuntimeVirtualTextureVolume bound to an asset
 *                       and fit it to one actor's bounds with the editor's own "Set Bounds"
 *                       (RuntimeVirtualTexture::SetBounds). Dry-run supported.
 *   - landscape_set_virtual_textures : set ALandscapeProxy::RuntimeVirtualTextures and,
 *                       optionally, VirtualTextureRenderPassType on one landscape, through
 *                       PostEditChangeProperty. Dry-run supported.
 */
class FMCPVirtualTextureCommands
{
public:
	FMCPVirtualTextureCommands() = default;

	TSharedPtr<FJsonObject> HandleCommand(const FString& CommandType, const TSharedPtr<FJsonObject>& Params);

private:
	TSharedPtr<FJsonObject> HandleCreate(const TSharedPtr<FJsonObject>& Params);
	TSharedPtr<FJsonObject> HandleInspect(const TSharedPtr<FJsonObject>& Params);
	TSharedPtr<FJsonObject> HandleVolumeFit(const TSharedPtr<FJsonObject>& Params);

	// MCPVirtualTextureCommands_Landscape.cpp
	TSharedPtr<FJsonObject> HandleLandscapeSet(const TSharedPtr<FJsonObject>& Params);
};
