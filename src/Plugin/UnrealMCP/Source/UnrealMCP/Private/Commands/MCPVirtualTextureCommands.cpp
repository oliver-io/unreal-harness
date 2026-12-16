// Runtime Virtual Texture commands. Editor only. File map:
//   MCPVirtualTextureCommands.cpp            dispatch, rvt_create, rvt_inspect, rvt_volume_fit (this file)
//   MCPVirtualTextureCommands_Landscape.cpp  landscape_set_virtual_textures
//   MCPVirtualTextureInternal.h              the helpers both files use (private to this folder)
//
// Engine facts this file relies on (UE 5.7 source):
//   - URuntimeVirtualTexture settings are protected UPROPERTYs (VT/RuntimeVirtualTexture.h:24-91:
//     TileCount :30, TileSize :34, TileBorderSize :38, MaterialType :42, bCompressTextures :46,
//     bUseLowQualityCompression :52, bAdaptive :75, bContinuousUpdate :79, RemoveLowMips :83) —
//     written here by reflection; the public getters (:103-138) read them back.
//   - The asset factory only does NewObject (RuntimeVirtualTextureFactory.cpp:25-30); its class
//     is not exported, so the asset is created the same way here.
//   - A volume is made the way the Landscape details button makes one
//     (LandscapeProxyUIDetails.cpp:603-607): SpawnActor<ARuntimeVirtualTextureVolume>,
//     SetVirtualTexture, SetBoundsAlignActor, RuntimeVirtualTexture::SetBounds
//     (RuntimeVirtualTextureSetBounds.h:13, VIRTUALTEXTURINGEDITOR_API). SetBounds takes the
//     bounds of the align actor AND of every primitive that draws into the asset
//     (RuntimeVirtualTextureSetBounds.cpp:35-64) and moves the owner actor (:143-145).
//   - A volume covers its component's unit box (RuntimeVirtualTextureComponent.cpp:263-266).
//   - ALandscapeProxy::RuntimeVirtualTextures (LandscapeProxy.h:607) and
//     VirtualTextureRenderPassType (:644) are public; a change of either is picked up in
//     ALandscapeProxy::PostEditChangeProperty (LandscapeEdit.cpp:6165-6166 →
//     MarkComponentsRenderStateDirty). ALandscapeProxy::SetVirtualTextureRenderPassType is not
//     exported (MinimalAPI class, LandscapeProxy.h:416, :647), so it is not called.

#include "Commands/MCPVirtualTextureCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPVirtualTextureInternal.h"

#include "Editor.h"
#include "EngineUtils.h"
#include "Engine/World.h"
#include "HAL/IConsoleManager.h"
#include "Misc/PackageName.h"
#include "PixelFormat.h"
#include "UObject/Package.h"
#include "UObject/UnrealType.h"
#include "VT/RuntimeVirtualTexture.h"
#include "VT/RuntimeVirtualTextureEnum.h"
#include "VT/RuntimeVirtualTextureVolume.h"
#include "Components/RuntimeVirtualTextureComponent.h"
#include "Landscape.h"
#include "LandscapeProxy.h"
#if WITH_EDITOR
#include "AssetRegistry/AssetRegistryModule.h"
#include "EditorAssetLibrary.h"
#include "RuntimeVirtualTextureSetBounds.h"
#include "ScopedTransaction.h"
#endif

TSharedPtr<FJsonObject> FMCPVirtualTextureCommands::HandleCommand(const FString& CommandType, const TSharedPtr<FJsonObject>& Params)
{
	if (CommandType == TEXT("rvt_create"))                     return HandleCreate(Params);
	if (CommandType == TEXT("rvt_inspect"))                    return HandleInspect(Params);
	if (CommandType == TEXT("rvt_volume_fit"))                 return HandleVolumeFit(Params);
	if (CommandType == TEXT("landscape_set_virtual_textures")) return HandleLandscapeSet(Params);

	return FMCPCommonUtils::CreateErrorResponse(
		FString::Printf(TEXT("Unknown virtual texture command: %s"), *CommandType),
		EMCPErrorCode::InvalidArgument,
		TEXT("`command` must be one of: rvt_create, rvt_inspect, rvt_volume_fit, landscape_set_virtual_textures."));
}

#if WITH_EDITOR

static TArray<TSharedPtr<FJsonValue>> RvtVec(const FVector& V)
{
	return { MakeShared<FJsonValueNumber>(V.X), MakeShared<FJsonValueNumber>(V.Y), MakeShared<FJsonValueNumber>(V.Z) };
}

static AActor* RvtFindActor(UWorld* World, const FString& Name)
{
	for (FActorIterator It(World); It; ++It)
	{
		if (*It && (It->GetActorLabel() == Name || It->GetName() == Name))
		{
			return *It;
		}
	}
	return nullptr;
}

static bool RvtSetInt(UObject* Obj, const TCHAR* Name, int32 Value)
{
	FIntProperty* Prop = FindFProperty<FIntProperty>(Obj->GetClass(), Name);
	if (Prop) Prop->SetPropertyValue_InContainer(Obj, Value);
	return Prop != nullptr;
}

static bool RvtSetBool(UObject* Obj, const TCHAR* Name, bool bValue)
{
	FBoolProperty* Prop = FindFProperty<FBoolProperty>(Obj->GetClass(), Name);
	if (Prop) Prop->SetPropertyValue_InContainer(Obj, bValue);
	return Prop != nullptr;
}

static bool RvtSetFloat(UObject* Obj, const TCHAR* Name, float Value)
{
	FFloatProperty* Prop = FindFProperty<FFloatProperty>(Obj->GetClass(), Name);
	if (Prop) Prop->SetPropertyValue_InContainer(Obj, Value);
	return Prop != nullptr;
}

static bool RvtSetEnum(UObject* Obj, const TCHAR* Name, int64 Value)
{
	FEnumProperty* Prop = FindFProperty<FEnumProperty>(Obj->GetClass(), Name);
	if (Prop) Prop->GetUnderlyingProperty()->SetIntPropertyValue(Prop->ContainerPtrToValuePtr<void>(Obj), Value);
	return Prop != nullptr;
}

static int32 RvtGetInt(const UObject* Obj, const TCHAR* Name)
{
	const FIntProperty* Prop = FindFProperty<FIntProperty>(Obj->GetClass(), Name);
	return Prop ? Prop->GetPropertyValue_InContainer(Obj) : 0;
}

static TSharedPtr<FJsonObject> RvtAssetJson(const URuntimeVirtualTexture* VT)
{
	TSharedPtr<FJsonObject> O = MakeShared<FJsonObject>();
	O->SetStringField(TEXT("path"), VT->GetPathName());
	O->SetStringField(TEXT("material_type"), StaticEnum<ERuntimeVirtualTextureMaterialType>()->GetNameStringByValue((int64)VT->GetMaterialType()));
	O->SetNumberField(TEXT("tile_count_setting"), RvtGetInt(VT, TEXT("TileCount")));
	O->SetNumberField(TEXT("tile_size_setting"), RvtGetInt(VT, TEXT("TileSize")));
	O->SetNumberField(TEXT("tile_border_size_setting"), RvtGetInt(VT, TEXT("TileBorderSize")));
	O->SetNumberField(TEXT("tile_count"), VT->GetTileCount());
	O->SetNumberField(TEXT("tile_size_texels"), VT->GetTileSize());
	O->SetNumberField(TEXT("size_texels"), VT->GetSize());
	O->SetBoolField(TEXT("compress_textures"), VT->GetCompressTextures());
	O->SetBoolField(TEXT("adaptive"), VT->GetAdaptivePageTable());
	O->SetBoolField(TEXT("continuous_update"), VT->GetContinuousUpdate());
	O->SetBoolField(TEXT("single_physical_space"), VT->GetSinglePhysicalSpace());
	O->SetNumberField(TEXT("remove_low_mips"), VT->GetRemoveLowMips());
	TArray<TSharedPtr<FJsonValue>> Layers;
	for (int32 Layer = 0; Layer < VT->GetLayerCount(); ++Layer)
	{
		Layers.Add(MakeShared<FJsonValueString>(FString(GPixelFormats[VT->GetLayerFormat(Layer)].Name)));
	}
	O->SetArrayField(TEXT("layer_formats"), Layers);
	return O;
}

static TSharedPtr<FJsonObject> RvtVolumeJson(const ARuntimeVirtualTextureVolume* Volume)
{
	TSharedPtr<FJsonObject> O = MakeShared<FJsonObject>();
	URuntimeVirtualTextureComponent* Comp = Volume->VirtualTextureComponent;
	O->SetStringField(TEXT("label"), Volume->GetActorLabel());
	O->SetStringField(TEXT("name"), Volume->GetName());
	O->SetStringField(TEXT("level"), Volume->GetLevel() ? Volume->GetLevel()->GetOutermost()->GetName() : FString());
	if (Comp)
	{
		const URuntimeVirtualTexture* VT = Comp->GetVirtualTexture();
		const FBox Box = Comp->Bounds.GetBox();
		const AActor* Align = Comp->GetBoundsAlignActor().Get();
		O->SetStringField(TEXT("virtual_texture"), VT ? VT->GetPathName() : FString());
		O->SetStringField(TEXT("bounds_align_actor"), Align ? Align->GetActorLabel() : FString());
		O->SetArrayField(TEXT("location"), RvtVec(Comp->GetComponentLocation()));
		O->SetArrayField(TEXT("size_cm"), RvtVec(Comp->GetComponentScale()));
		O->SetArrayField(TEXT("bounds_min"), RvtVec(Box.Min));
		O->SetArrayField(TEXT("bounds_max"), RvtVec(Box.Max));
		if (VT && VT->GetSize() > 0)
		{
			// One texel of the highest mip, in cm of world (volume size / virtual size).
			O->SetNumberField(TEXT("texel_cm_x"), Comp->GetComponentScale().X / VT->GetSize());
			O->SetNumberField(TEXT("texel_cm_y"), Comp->GetComponentScale().Y / VT->GetSize());
		}
	}
	return O;
}

static bool RvtBoxCoversXY(const FBox& Outer, const FBox& Inner)
{
	return Outer.IsValid && Inner.IsValid
		&& Outer.Min.X <= Inner.Min.X && Outer.Min.Y <= Inner.Min.Y
		&& Outer.Max.X >= Inner.Max.X && Outer.Max.Y >= Inner.Max.Y;
}

#endif // WITH_EDITOR

// ─── rvt_create ─────────────────────────────────────────────────────────────

TSharedPtr<FJsonObject> FMCPVirtualTextureCommands::HandleCreate(const TSharedPtr<FJsonObject>& Params)
{
#if !WITH_EDITOR
	return FMCPCommonUtils::CreateErrorResponse(TEXT("rvt_create requires the editor"), EMCPErrorCode::Internal, TEXT("Unavailable in this build configuration."));
#else
	FString AssetPath;
	if (!Params.IsValid() || !Params->TryGetStringField(TEXT("asset_path"), AssetPath) || AssetPath.IsEmpty())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing required param: asset_path"), EMCPErrorCode::InvalidArgument,
			TEXT("`asset_path` is the package path of the new asset, e.g. /Game/World/Ground/RVT_Ground."));
	}
	if (AssetPath.Contains(TEXT(".")) || !FPackageName::IsValidLongPackageName(AssetPath))
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Not a package path: %s"), *AssetPath), EMCPErrorCode::InvalidPath,
			TEXT("Give the long package name without an object suffix, e.g. /Game/World/Ground/RVT_Ground."));
	}
	if (UEditorAssetLibrary::DoesAssetExist(AssetPath))
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Asset already exists: %s"), *AssetPath), EMCPErrorCode::NameCollision,
			TEXT("No silent overwrite. rvt_inspect reads the existing asset; pick another path or delete it first."));
	}

	const UEnum* TypeEnum = StaticEnum<ERuntimeVirtualTextureMaterialType>();
	FString TypeName;
	int64 TypeValue = INDEX_NONE;
	if (Params->TryGetStringField(TEXT("material_type"), TypeName) && !TypeName.IsEmpty())
	{
		TypeValue = TypeEnum->GetValueByNameString(TypeName);
		if (TypeValue == INDEX_NONE || TypeValue >= (int64)ERuntimeVirtualTextureMaterialType::Count)
		{
			return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Unknown material_type '%s'"), *TypeName), EMCPErrorCode::InvalidArgument,
				TEXT("One of ERuntimeVirtualTextureMaterialType: BaseColor, Mask4, BaseColor_Normal_Roughness, BaseColor_Normal_Specular, BaseColor_Normal_Specular_YCoCg, BaseColor_Normal_Specular_Mask_YCoCg, WorldHeight, Displacement."));
		}
	}

	// Raw property values, in the ranges the asset editor offers (RuntimeVirtualTexture.h:29-38, :82).
	struct FIntSetting { const TCHAR* Key; const TCHAR* Property; int32 Min; int32 Max; bool bGiven; int32 Value; };
	FIntSetting Ints[] = {
		{ TEXT("tile_count"), TEXT("TileCount"), 0, 12, false, 0 },
		{ TEXT("tile_size"), TEXT("TileSize"), 0, 4, false, 0 },
		{ TEXT("tile_border_size"), TEXT("TileBorderSize"), 0, 4, false, 0 },
		{ TEXT("remove_low_mips"), TEXT("RemoveLowMips"), 0, 5, false, 0 },
	};
	for (FIntSetting& S : Ints)
	{
		double Number = 0.0;
		if (Params->TryGetNumberField(S.Key, Number))
		{
			S.bGiven = true;
			S.Value = FMath::RoundToInt32(Number);
			if (S.Value < S.Min || S.Value > S.Max)
			{
				return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("%s %d out of range %d..%d"), S.Key, S.Value, S.Min, S.Max), EMCPErrorCode::OutOfRange,
					TEXT("These are the asset's own settings: tile_count and tile_size are exponents (tiles = 2^tile_count, texels per tile = 2^(tile_size+6)), tile_border_size is the border setting, remove_low_mips a mip count."));
			}
		}
	}
	struct FBoolSetting { const TCHAR* Key; const TCHAR* Property; bool bGiven; bool bValue; };
	FBoolSetting Bools[] = {
		{ TEXT("compress_textures"), TEXT("bCompressTextures"), false, false },
		{ TEXT("use_low_quality_compression"), TEXT("bUseLowQualityCompression"), false, false },
		{ TEXT("adaptive"), TEXT("bAdaptive"), false, false },
		{ TEXT("continuous_update"), TEXT("bContinuousUpdate"), false, false },
	};
	for (FBoolSetting& S : Bools)
	{
		S.bGiven = Params->TryGetBoolField(S.Key, S.bValue);
	}

	if (FMCPCommonUtils::ParseDryRun(Params))
	{
		TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
		Entry->SetStringField(TEXT("path"), AssetPath);
		Entry->SetStringField(TEXT("class"), TEXT("RuntimeVirtualTexture"));
		if (TypeValue != INDEX_NONE) Entry->SetStringField(TEXT("material_type"), TypeEnum->GetNameStringByValue(TypeValue));
		for (const FIntSetting& S : Ints) if (S.bGiven) Entry->SetNumberField(S.Key, S.Value);
		for (const FBoolSetting& S : Bools) if (S.bGiven) Entry->SetBoolField(S.Key, S.bValue);
		TArray<TSharedPtr<FJsonValue>> Added;
		Added.Add(MakeShared<FJsonValueObject>(Entry));
		TSharedPtr<FJsonObject> Diff = MakeShared<FJsonObject>();
		Diff->SetArrayField(TEXT("assets_added"), Added);
		return FMCPCommonUtils::CreateDryRunResponse(Diff);
	}

	UPackage* Package = CreatePackage(*AssetPath);
	URuntimeVirtualTexture* VT = Package
		? NewObject<URuntimeVirtualTexture>(Package, *FPackageName::GetShortName(AssetPath), RF_Public | RF_Standalone | RF_Transactional)
		: nullptr;
	if (!VT)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Could not create the RuntimeVirtualTexture object"), EMCPErrorCode::Internal,
			TEXT("CreatePackage / NewObject returned null; check the editor log."));
	}
	VT->PreEditChange(nullptr);
	if (TypeValue != INDEX_NONE) RvtSetEnum(VT, TEXT("MaterialType"), TypeValue);
	for (const FIntSetting& S : Ints) if (S.bGiven) RvtSetInt(VT, S.Property, S.Value);
	for (const FBoolSetting& S : Bools) if (S.bGiven) RvtSetBool(VT, S.Property, S.bValue);
	VT->PostEditChange();
	FAssetRegistryModule::AssetCreated(VT);
	VT->MarkPackageDirty();
	const bool bSaved = UEditorAssetLibrary::SaveAsset(VT->GetPathName(), /*bOnlyIfIsDirty=*/false);
	if (!bSaved)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Created %s but the save failed"), *AssetPath), EMCPErrorCode::Internal,
			TEXT("The asset exists in memory only. Check the editor log (read-only file, source control), then save or delete it."));
	}

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetObjectField(TEXT("asset"), RvtAssetJson(VT));
	Result->SetBoolField(TEXT("saved"), true);
	Result->SetBoolField(TEXT("success"), true);
	return Result;
#endif
}

// ─── rvt_inspect ────────────────────────────────────────────────────────────

TSharedPtr<FJsonObject> FMCPVirtualTextureCommands::HandleInspect(const TSharedPtr<FJsonObject>& Params)
{
#if !WITH_EDITOR
	return FMCPCommonUtils::CreateErrorResponse(TEXT("rvt_inspect requires the editor"), EMCPErrorCode::Internal, TEXT("Unavailable in this build configuration."));
#else
	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	FString AssetPath;
	if (Params.IsValid() && Params->TryGetStringField(TEXT("asset_path"), AssetPath) && !AssetPath.IsEmpty())
	{
		const URuntimeVirtualTexture* VT = RvtLoad(AssetPath);
		if (!VT)
		{
			return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("RuntimeVirtualTexture not found: %s"), *AssetPath), EMCPErrorCode::AssetNotFound,
				TEXT("`asset_path` did not load as a URuntimeVirtualTexture."));
		}
		Result->SetObjectField(TEXT("asset"), RvtAssetJson(VT));
	}

	// The project switch every runtime virtual texture depends on (RenderUtils.cpp:1166-1172).
	const IConsoleVariable* VtVar = IConsoleManager::Get().FindConsoleVariable(TEXT("r.VirtualTextures"));
	Result->SetBoolField(TEXT("virtual_textures_enabled"), VtVar && VtVar->GetInt() != 0);

	UWorld* World = RvtEditorWorld();
	if (!World)
	{
		return RvtNoWorld();
	}
	TArray<TSharedPtr<FJsonValue>> Volumes;
	for (TActorIterator<ARuntimeVirtualTextureVolume> It(World); It; ++It)
	{
		if (*It) Volumes.Add(MakeShared<FJsonValueObject>(RvtVolumeJson(*It)));
	}
	TArray<TSharedPtr<FJsonValue>> Landscapes;
	for (TActorIterator<ALandscapeProxy> It(World); It; ++It)
	{
		if (*It) Landscapes.Add(MakeShared<FJsonValueObject>(RvtLandscapeJson(*It)));
	}
	Result->SetStringField(TEXT("world"), World->GetOutermost()->GetName());
	Result->SetArrayField(TEXT("volumes"), Volumes);
	Result->SetArrayField(TEXT("landscapes"), Landscapes);
	Result->SetBoolField(TEXT("success"), true);
	return Result;
#endif
}

// ─── rvt_volume_fit ─────────────────────────────────────────────────────────

TSharedPtr<FJsonObject> FMCPVirtualTextureCommands::HandleVolumeFit(const TSharedPtr<FJsonObject>& Params)
{
#if !WITH_EDITOR
	return FMCPCommonUtils::CreateErrorResponse(TEXT("rvt_volume_fit requires the editor"), EMCPErrorCode::Internal, TEXT("Unavailable in this build configuration."));
#else
	FString AssetPath, TargetName, Label;
	if (!Params.IsValid() || !Params->TryGetStringField(TEXT("virtual_texture"), AssetPath) || AssetPath.IsEmpty()
		|| !Params->TryGetStringField(TEXT("bounds_actor"), TargetName) || TargetName.IsEmpty())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing required param: virtual_texture and bounds_actor"), EMCPErrorCode::InvalidArgument,
			TEXT("`virtual_texture` = a RuntimeVirtualTexture asset path; `bounds_actor` = label or name of the actor to fit to (a landscape, a floor mesh)."));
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
	URuntimeVirtualTexture* VT = RvtLoad(AssetPath);
	if (!VT)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("RuntimeVirtualTexture not found: %s"), *AssetPath), EMCPErrorCode::AssetNotFound,
			TEXT("Create it with rvt_create."));
	}
	AActor* Target = RvtFindActor(World, TargetName);
	if (!Target)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Actor not found: %s"), *TargetName), EMCPErrorCode::ActorNotFound,
			TEXT("`bounds_actor` matched no actor label or name in the editor world."));
	}
	// A landscape reports all its components, loaded or not (the engine's Set Bounds does the same, RuntimeVirtualTextureSetBounds.cpp:39-43).
	const ALandscape* TargetLandscape = Cast<ALandscape>(Target);
	const FBox TargetBox = TargetLandscape ? TargetLandscape->GetCompleteBounds() : Target->GetComponentsBoundingBox(/*bNonColliding=*/true);
	if (!TargetBox.IsValid)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("'%s' has no bounds to fit to"), *TargetName), EMCPErrorCode::InvalidArgument,
			TEXT("The actor has no registered primitive components. Nothing was changed."));
	}

	TArray<ARuntimeVirtualTextureVolume*> Bound;
	for (TActorIterator<ARuntimeVirtualTextureVolume> It(World); It; ++It)
	{
		if (*It && It->VirtualTextureComponent && It->VirtualTextureComponent->GetVirtualTexture() == VT)
		{
			Bound.Add(*It);
		}
	}
	if (Bound.Num() > 1)
	{
		FString Labels;
		for (const ARuntimeVirtualTextureVolume* V : Bound)
		{
			if (!Labels.IsEmpty()) Labels += TEXT(", ");
			Labels += V->GetActorLabel();
		}
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("%d volumes are bound to %s: %s"), Bound.Num(), *AssetPath, *Labels), EMCPErrorCode::AmbiguousTarget,
			TEXT("This tool keeps one volume per asset in a world. Delete the extra volumes, then fit again. Nothing was changed."));
	}
	ARuntimeVirtualTextureVolume* Volume = Bound.Num() == 1 ? Bound[0] : nullptr;
	const bool bReuse = Volume != nullptr;
	if (!Params->TryGetStringField(TEXT("label"), Label) || Label.IsEmpty())
	{
		Label = FString::Printf(TEXT("RVTVolume_%s"), *VT->GetName());
	}
	if (!bReuse && RvtFindActor(World, Label))
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("An actor labelled '%s' already exists"), *Label), EMCPErrorCode::NameCollision,
			TEXT("Pass another `label`. Nothing was changed."));
	}
	double Expand = 0.0;
	const bool bHasExpand = Params->TryGetNumberField(TEXT("expand_bounds"), Expand);
	if (bHasExpand && Expand < 0.0)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("expand_bounds must be >= 0"), EMCPErrorCode::OutOfRange, TEXT("Centimetres added on every side of the fitted bounds."));
	}
	bool bSnap = false;
	const bool bHasSnap = Params->TryGetBoolField(TEXT("snap_to_landscape"), bSnap);

	if (FMCPCommonUtils::ParseDryRun(Params))
	{
		TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
		Entry->SetStringField(TEXT("action"), bReuse ? TEXT("refit_existing") : TEXT("spawn"));
		Entry->SetStringField(TEXT("label"), bReuse ? Volume->GetActorLabel() : Label);
		Entry->SetStringField(TEXT("virtual_texture"), VT->GetPathName());
		Entry->SetStringField(TEXT("bounds_actor"), Target->GetActorLabel());
		Entry->SetArrayField(TEXT("bounds_actor_min"), RvtVec(TargetBox.Min));
		Entry->SetArrayField(TEXT("bounds_actor_max"), RvtVec(TargetBox.Max));
		TArray<TSharedPtr<FJsonValue>> Entries;
		Entries.Add(MakeShared<FJsonValueObject>(Entry));
		TSharedPtr<FJsonObject> Diff = MakeShared<FJsonObject>();
		Diff->SetArrayField(bReuse ? TEXT("actors_updated") : TEXT("actors_added"), Entries);
		return FMCPCommonUtils::CreateDryRunResponse(Diff);
	}

	{
		const FScopedTransaction Transaction(NSLOCTEXT("UnrealMCP", "RvtVolumeFit", "MCP: Fit Runtime Virtual Texture Volume"));
		if (!Volume)
		{
			FActorSpawnParameters SpawnParams;
			SpawnParams.OverrideLevel = World->GetCurrentLevel();
			Volume = World->SpawnActor<ARuntimeVirtualTextureVolume>(ARuntimeVirtualTextureVolume::StaticClass(), FTransform::Identity, SpawnParams);
			if (!Volume || !Volume->VirtualTextureComponent)
			{
				return FMCPCommonUtils::CreateErrorResponse(TEXT("SpawnActor<ARuntimeVirtualTextureVolume> failed"), EMCPErrorCode::Internal, TEXT("Check the editor log."));
			}
			Volume->SetActorLabel(Label);
		}
		URuntimeVirtualTextureComponent* Comp = Volume->VirtualTextureComponent;
		Volume->Modify();
		Comp->Modify();
		Comp->SetVirtualTexture(VT);
		Comp->SetBoundsAlignActor(Target);
		if (bHasExpand) RvtSetFloat(Comp, TEXT("ExpandBounds"), (float)Expand);
		if (bHasSnap) RvtSetBool(Comp, TEXT("bSnapBoundsToLandscape"), bSnap);
		RuntimeVirtualTexture::SetBounds(Comp);
		Comp->MarkRenderStateDirty();
		Volume->MarkPackageDirty();
	}

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetObjectField(TEXT("volume"), RvtVolumeJson(Volume));
	Result->SetBoolField(TEXT("reused"), bReuse);
	Result->SetArrayField(TEXT("bounds_actor_min"), RvtVec(TargetBox.Min));
	Result->SetArrayField(TEXT("bounds_actor_max"), RvtVec(TargetBox.Max));
	Result->SetBoolField(TEXT("covers_bounds_actor_xy"), RvtBoxCoversXY(Volume->VirtualTextureComponent->Bounds.GetBox(), TargetBox));
	Result->SetBoolField(TEXT("saved"), false);
	Result->SetStringField(TEXT("persist"), TEXT("A level edit: save the level with level_save."));
	Result->SetBoolField(TEXT("success"), true);
	return Result;
#endif
}
