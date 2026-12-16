// Private to Commands/: what MCPVirtualTextureCommands.cpp and its satellite share.
// See MCPVirtualTextureCommands.cpp header for the file map.
#pragma once

#include "CoreMinimal.h"
#include "Json.h"
#include "Commands/MCPCommonUtils.h"
#include "Editor.h"
#include "Engine/World.h"
#include "VT/RuntimeVirtualTexture.h"
#include "VT/RuntimeVirtualTextureEnum.h"
#include "LandscapeProxy.h"
#if WITH_EDITOR
#include "EditorAssetLibrary.h"

static UWorld* RvtEditorWorld()
{
	return GEditor ? GEditor->GetEditorWorldContext().World() : nullptr;
}

static TSharedPtr<FJsonObject> RvtNoWorld()
{
	return FMCPCommonUtils::CreateErrorResponse(TEXT("No editor world"), EMCPErrorCode::Internal,
		TEXT("GEditor world is unavailable — retry once the editor has finished loading a map."));
}

static URuntimeVirtualTexture* RvtLoad(const FString& Path)
{
	return Path.IsEmpty() ? nullptr : Cast<URuntimeVirtualTexture>(UEditorAssetLibrary::LoadAsset(Path));
}

static TArray<TSharedPtr<FJsonValue>> RvtPathArray(const TArray<TObjectPtr<URuntimeVirtualTexture>>& Textures)
{
	TArray<TSharedPtr<FJsonValue>> Out;
	for (const URuntimeVirtualTexture* VT : Textures)
	{
		Out.Add(MakeShared<FJsonValueString>(VT ? VT->GetPathName() : FString()));
	}
	return Out;
}

static FString RvtPassName(ERuntimeVirtualTextureMainPassType Type)
{
	return StaticEnum<ERuntimeVirtualTextureMainPassType>()->GetNameStringByValue((int64)Type);
}

static TSharedPtr<FJsonObject> RvtLandscapeJson(const ALandscapeProxy* Proxy)
{
	TSharedPtr<FJsonObject> O = MakeShared<FJsonObject>();
	O->SetStringField(TEXT("label"), Proxy->GetActorLabel());
	O->SetStringField(TEXT("class"), Proxy->GetClass()->GetName());
	O->SetStringField(TEXT("guid"), Proxy->GetLandscapeGuid().ToString());
	O->SetArrayField(TEXT("virtual_textures"), RvtPathArray(Proxy->RuntimeVirtualTextures));
	O->SetStringField(TEXT("draw_in_main_pass"), RvtPassName(Proxy->VirtualTextureRenderPassType));
	return O;
}

#endif // WITH_EDITOR
