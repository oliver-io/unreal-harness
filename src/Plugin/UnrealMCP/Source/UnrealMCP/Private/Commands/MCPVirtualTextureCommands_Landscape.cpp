// Satellite of MCPVirtualTextureCommands.cpp (dispatch and the file map live there) — the
// `landscape_set_virtual_textures` handler.

#include "Commands/MCPVirtualTextureCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPVirtualTextureInternal.h"

#include "EngineUtils.h"
#include "UObject/UnrealType.h"
#include "Landscape.h"
#if WITH_EDITOR
#include "ScopedTransaction.h"
#endif

// ─── landscape_set_virtual_textures ─────────────────────────────────────────

TSharedPtr<FJsonObject> FMCPVirtualTextureCommands::HandleLandscapeSet(const TSharedPtr<FJsonObject>& Params)
{
#if !WITH_EDITOR
	return FMCPCommonUtils::CreateErrorResponse(TEXT("landscape_set_virtual_textures requires the editor"), EMCPErrorCode::Internal, TEXT("Unavailable in this build configuration."));
#else
	FString ActorName;
	const TArray<TSharedPtr<FJsonValue>>* PathValues = nullptr;
	if (!Params.IsValid() || !Params->TryGetStringField(TEXT("actor_name"), ActorName) || ActorName.IsEmpty()
		|| !Params->TryGetArrayField(TEXT("virtual_textures"), PathValues) || !PathValues)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing required param: actor_name and virtual_textures"), EMCPErrorCode::InvalidArgument,
			TEXT("`actor_name` = the ALandscape's label; `virtual_textures` = the complete list of RuntimeVirtualTexture asset paths it draws into ([] clears it)."));
	}
	UWorld* World = RvtEditorWorld();
	if (!World)
	{
		return RvtNoWorld();
	}
	if (GEditor->IsPlaySessionInProgress())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("A Play-In-Editor session is running"), EMCPErrorCode::PieActive, TEXT("Stop PIE (pie_stop) first."));
	}
	ALandscapeProxy* Named = nullptr;
	for (TActorIterator<ALandscapeProxy> It(World); It; ++It)
	{
		if (*It && (It->GetActorLabel() == ActorName || It->GetName() == ActorName))
		{
			Named = *It;
			break;
		}
	}
	if (!Named)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Landscape actor not found: %s"), *ActorName), EMCPErrorCode::ActorNotFound,
			TEXT("`actor_name` matched no ALandscapeProxy (label or internal name). landscape_inspect lists them."));
	}
	ALandscape* Landscape = Cast<ALandscape>(Named);
	if (!Landscape)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("'%s' is a %s, part of a larger landscape"), *ActorName, *Named->GetClass()->GetName()), EMCPErrorCode::InvalidArgument,
			TEXT("Pass the ALandscape: its streaming proxies take the value from it. Nothing was changed."));
	}
	if (Landscape->IsInLevelInstance() && !Landscape->IsInEditLevelInstance())
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("'%s' belongs to a Level Instance"), *ActorName), EMCPErrorCode::InvalidArgument,
			TEXT("Open its source level and set it there. Nothing was changed."));
	}

	TArray<URuntimeVirtualTexture*> Wanted;
	for (const TSharedPtr<FJsonValue>& Value : *PathValues)
	{
		const FString Path = Value.IsValid() ? Value->AsString() : FString();
		URuntimeVirtualTexture* VT = RvtLoad(Path);
		if (!VT)
		{
			return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("RuntimeVirtualTexture not found: %s"), *Path), EMCPErrorCode::AssetNotFound,
				TEXT("Every entry of `virtual_textures` must load as a URuntimeVirtualTexture. Nothing was changed."));
		}
		Wanted.AddUnique(VT);
	}
	const UEnum* PassEnum = StaticEnum<ERuntimeVirtualTextureMainPassType>();
	FString PassName;
	int64 PassValue = INDEX_NONE;
	if (Params->TryGetStringField(TEXT("draw_in_main_pass"), PassName) && !PassName.IsEmpty())
	{
		PassValue = PassEnum->GetValueByNameString(PassName);
		if (PassValue == INDEX_NONE)
		{
			return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Unknown draw_in_main_pass '%s'"), *PassName), EMCPErrorCode::InvalidArgument,
				TEXT("One of ERuntimeVirtualTextureMainPassType: Always (drawn in the scene and into the texture), Exclusive (in the scene only where no volume hides it), Never (texture only)."));
		}
	}

	const TArray<TSharedPtr<FJsonValue>> Before = RvtPathArray(Landscape->RuntimeVirtualTextures);
	const FString PassBefore = RvtPassName(Landscape->VirtualTextureRenderPassType);
	if (FMCPCommonUtils::ParseDryRun(Params))
	{
		TArray<TSharedPtr<FJsonValue>> After;
		for (const URuntimeVirtualTexture* VT : Wanted) After.Add(MakeShared<FJsonValueString>(VT->GetPathName()));
		TArray<TSharedPtr<FJsonValue>> Changes;
		TSharedPtr<FJsonObject> A = MakeShared<FJsonObject>();
		A->SetStringField(TEXT("actor"), Landscape->GetActorLabel());
		A->SetStringField(TEXT("prop"), TEXT("RuntimeVirtualTextures"));
		A->SetArrayField(TEXT("before"), Before);
		A->SetArrayField(TEXT("after"), After);
		Changes.Add(MakeShared<FJsonValueObject>(A));
		if (PassValue != INDEX_NONE)
		{
			TSharedPtr<FJsonObject> B = MakeShared<FJsonObject>();
			B->SetStringField(TEXT("actor"), Landscape->GetActorLabel());
			B->SetStringField(TEXT("prop"), TEXT("VirtualTextureRenderPassType"));
			B->SetStringField(TEXT("before"), PassBefore);
			B->SetStringField(TEXT("after"), PassEnum->GetNameStringByValue(PassValue));
			Changes.Add(MakeShared<FJsonValueObject>(B));
		}
		TSharedPtr<FJsonObject> Diff = MakeShared<FJsonObject>();
		Diff->SetArrayField(TEXT("properties_changed"), Changes);
		return FMCPCommonUtils::CreateDryRunResponse(Diff);
	}

	{
		const FScopedTransaction Transaction(NSLOCTEXT("UnrealMCP", "LandscapeSetRvt", "MCP: Set Landscape Virtual Textures"));
		Landscape->Modify();
		FProperty* ArrayProp = FindFProperty<FProperty>(ALandscapeProxy::StaticClass(), GET_MEMBER_NAME_CHECKED(ALandscapeProxy, RuntimeVirtualTextures));
		Landscape->PreEditChange(ArrayProp);
		Landscape->RuntimeVirtualTextures.Reset();
		for (URuntimeVirtualTexture* VT : Wanted) Landscape->RuntimeVirtualTextures.Add(VT);
		FPropertyChangedEvent ArrayEvent(ArrayProp, EPropertyChangeType::ValueSet);
		Landscape->PostEditChangeProperty(ArrayEvent);
		if (PassValue != INDEX_NONE)
		{
			FProperty* PassProp = FindFProperty<FProperty>(ALandscapeProxy::StaticClass(), GET_MEMBER_NAME_CHECKED(ALandscapeProxy, VirtualTextureRenderPassType));
			Landscape->PreEditChange(PassProp);
			Landscape->VirtualTextureRenderPassType = (ERuntimeVirtualTextureMainPassType)PassValue;
			FPropertyChangedEvent PassEvent(PassProp, EPropertyChangeType::ValueSet);
			Landscape->PostEditChangeProperty(PassEvent);
		}
		Landscape->MarkPackageDirty();
	}

	// Read back the landscape and every loaded proxy of it: a proxy that still differs is reported, not hidden.
	TArray<TSharedPtr<FJsonValue>> Proxies, OutOfSync;
	for (TActorIterator<ALandscapeProxy> It(World); It; ++It)
	{
		if (!*It || It->GetLandscapeGuid() != Landscape->GetLandscapeGuid()) continue;
		Proxies.Add(MakeShared<FJsonValueObject>(RvtLandscapeJson(*It)));
		if (It->RuntimeVirtualTextures != Landscape->RuntimeVirtualTextures || It->VirtualTextureRenderPassType != Landscape->VirtualTextureRenderPassType)
		{
			OutOfSync.Add(MakeShared<FJsonValueString>(It->GetActorLabel()));
		}
	}
	if (OutOfSync.Num() > 0)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("%d streaming proxies did not take the value from '%s'"), OutOfSync.Num(), *ActorName), EMCPErrorCode::Internal,
			TEXT("The ALandscape WAS changed; a proxy overrides the shared property or was not synchronized. rvt_inspect lists each proxy's value."));
	}
	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetArrayField(TEXT("before"), Before);
	Result->SetStringField(TEXT("draw_in_main_pass_before"), PassBefore);
	Result->SetArrayField(TEXT("proxies"), Proxies);
	Result->SetBoolField(TEXT("saved"), false);
	Result->SetStringField(TEXT("persist"), TEXT("A level edit: save the level with level_save."));
	Result->SetBoolField(TEXT("success"), true);
	return Result;
#endif
}
