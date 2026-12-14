// Satellite of MCPLandscapeCommands.cpp (dispatch lives there) — the
// `landscape_create_from_heightmap` handler: spawn an ALandscape in the editor
// world's current level and import a uint16 height grid into it.
//
// Engine path followed (UE 5.7): the editor's "New Landscape → Create / Import"
// button, FLandscapeEditorDetailCustomization_NewLandscape::OnCreateButtonClicked
// (Editor/LandscapeEditor/Private/LandscapeEditorDetailCustomization_NewLandscape.cpp:1125-1279):
//   SpawnActor<ALandscape> → LandscapeMaterial → SetActorRelativeScale3D →
//   StaticLightingLOD → ALandscapeProxy::Import(NewGuid, 0, 0, SizeX-1, SizeY-1,
//   SectionsPerComponent, QuadsPerSection, {FGuid(): heights}, path,
//   {FGuid(): layers}, alphamap type, {}) → label → UpdateLayerInfoMap →
//   ULandscapeSubsystem::ChangeGridSize (World Partition only).
// The landscape-region branch of that button (WP landscapes larger than the
// region size, saved region by region) is not taken: it needs a saved map and
// LandscapeEditorUtils (LandscapeEditor module); Import alone builds every
// component in memory, which is the button's own non-region path.
//
// Why this is safe where the bare spawn was not (docs/BUGS.md "Bare ALandscape
// spawn+delete"): Import sets a valid LandscapeGuid (LandscapeEdit.cpp:3204), so
// the later unregister is symmetric (Landscape.cpp:3111-3139 guard passes).
// Validation runs completely before the spawn, so a refused call spawns nothing.

#include "Commands/MCPLandscapeCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPLandscapeCreateInputs.h"

#include "Editor.h"
#include "EngineUtils.h"
#include "Engine/World.h"
#include "Engine/Level.h"
#include "EditorAssetLibrary.h"
#include "Materials/MaterialInterface.h"
#include "Misc/App.h"

#include "Landscape.h"
#include "LandscapeProxy.h"
#include "LandscapeInfo.h"
#include "LandscapeLayerInfoObject.h"
#include "LandscapeSubsystem.h"
#include "LandscapeSettings.h"
#if WITH_EDITOR
#include "LandscapeEdit.h"
#include "ScopedTransaction.h"
#endif

#if WITH_EDITOR

// LandscapeEditorObject.h:633 — the New Landscape panel's default World Partition grid size (components per proxy).
static constexpr int32 LandscapeCreateDefaultGridSizeComponents = 2;
// LandscapeEditorObject.cpp:34 — NewLandscape_DefaultScale.
static const FVector LandscapeCreateDefaultScale(100.0, 100.0, 100.0);

static TSharedPtr<FJsonObject> LandscapeCreateVecJson(const FVector& V)
{
	TSharedPtr<FJsonObject> O = MakeShared<FJsonObject>();
	O->SetNumberField(TEXT("x"), V.X);
	O->SetNumberField(TEXT("y"), V.Y);
	O->SetNumberField(TEXT("z"), V.Z);
	return O;
}

struct FLandscapeCreatePaintLayer
{
	ULandscapeLayerInfoObject* LayerInfo = nullptr;
	TArray<uint32> Weights;
	FString Source;
};

#endif // WITH_EDITOR

TSharedPtr<FJsonObject> FMCPLandscapeCommands::HandleCreateFromHeightmap(const TSharedPtr<FJsonObject>& Params)
{
#if !WITH_EDITOR
	return FMCPCommonUtils::CreateErrorResponse(
		TEXT("Landscape creation requires the editor"), EMCPErrorCode::Internal,
		TEXT("landscape_create_from_heightmap uses ALandscapeProxy::Import, which is editor-only."));
#else
	if (!Params.IsValid())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing params"), EMCPErrorCode::InvalidArgument,
			TEXT("Requires `label`, `width`, `height` and `heightmap_path` (or inline `heights`)."));
	}
	FLandscapeCreateError Err;

	// ── Validate: the editor world ─────────────────────────────────────────
	UWorld* World = GEditor ? GEditor->GetEditorWorldContext().World() : nullptr;
	if (!World)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("No editor world"), EMCPErrorCode::Internal,
			TEXT("GEditor world is unavailable — retry once the editor has finished loading a map."));
	}
	if (GEditor->IsPlaySessionInProgress())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("A Play-In-Editor session is running"), EMCPErrorCode::PieActive,
			TEXT("Stop PIE (pie_stop) first; landscapes are created in the editor world only."));
	}
	if (!FApp::CanEverRender())
	{
		// ALandscape::CanUpdateLayersContent (LandscapeEditLayers.cpp:7104-7111) is false without a renderer, so the
		// edit-layer merge that writes the final heightmap and collision never runs: the landscape would stay flat.
		return FMCPCommonUtils::CreateErrorResponse(TEXT("This editor cannot render (-nullrhi): the landscape's height data would never be merged"),
			EMCPErrorCode::FeatureDisabled,
			TEXT("Run against a GUI editor (launch-editor without -Headless). ALandscape::CanUpdateLayersContent requires FApp::CanEverRender()."));
	}
	ULevel* Level = World->GetCurrentLevel();
	if (!Level || !Level->bIsVisible)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("The editor world's current level is not visible"), EMCPErrorCode::InvalidArgument,
			TEXT("The editor's own New Landscape button refuses this too (NewLandscape.cpp:1142-1145). Make a visible level current."));
	}

	// ── Validate: label ────────────────────────────────────────────────────
	FString Label;
	if (!Params->TryGetStringField(TEXT("label"), Label) || Label.IsEmpty())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing required param: label"), EMCPErrorCode::InvalidArgument,
			TEXT("`label` is the new landscape actor's label; it must not be used by any actor in the editor world."));
	}
	for (TActorIterator<AActor> It(World); It; ++It)
	{
		if (*It && It->GetActorLabel() == Label)
		{
			return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("An actor labelled '%s' already exists (%s)"), *Label, *It->GetName()),
				EMCPErrorCode::NameCollision,
				TEXT("Pick another label, or remove the old landscape first with landscape_delete (dry_run first)."));
		}
	}

	// ── Validate: grid size + layout ───────────────────────────────────────
	int32 Width = 0, Height = 0, GivenQuads = 0, GivenSections = 0;
	Params->TryGetNumberField(TEXT("width"), Width);
	Params->TryGetNumberField(TEXT("height"), Height);
	Params->TryGetNumberField(TEXT("quads_per_section"), GivenQuads);
	Params->TryGetNumberField(TEXT("sections_per_component"), GivenSections);
	if (Width < 2 || Height < 2)
	{
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("width and height (vertex counts) must be >= 2; got %d x %d"), Width, Height),
			EMCPErrorCode::InvalidArgument, TEXT("width = vertices along X (columns), height = vertices along Y (rows)."));
	}
	const int32 MaxComponents = GetDefault<ULandscapeSettings>()->MaxComponents;   // LandscapeSettings.h:91
	int32 Quads = 0, Sections = 0;
	if (!LandscapeCreateResolveLayout(Width, Height, GivenQuads, GivenSections, MaxComponents, Quads, Sections, Err))
	{
		return Err.ToResponse();
	}
	const int32 ComponentQuads = Quads * Sections;
	const int32 ComponentsX = (Width - 1) / ComponentQuads;
	const int32 ComponentsY = (Height - 1) / ComponentQuads;
	const int64 Samples = (int64)Width * Height;

	// ── Validate: transform ────────────────────────────────────────────────
	FVector Location, Scale;
	FRotator Rotation;
	if (!LandscapeCreateReadVec(Params, TEXT("location"), FVector::ZeroVector, Location, Err)
		|| !LandscapeCreateReadVec(Params, TEXT("scale"), LandscapeCreateDefaultScale, Scale, Err)
		|| !LandscapeCreateReadRot(Params, TEXT("rotation"), Rotation, Err))
	{
		return Err.ToResponse();
	}
	if (Scale.X <= 0 || Scale.Y <= 0 || Scale.Z <= 0)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("scale components must all be > 0"), EMCPErrorCode::OutOfRange,
			TEXT("scale.x / scale.y = cm per quad; scale.z = cm per 128 raw height units (world z = location.z + (raw - 32768) * scale.z / 128)."));
	}

	// ── Validate: material ─────────────────────────────────────────────────
	FString MaterialPath;
	UMaterialInterface* Material = nullptr;
	if (Params->TryGetStringField(TEXT("material"), MaterialPath) && !MaterialPath.IsEmpty())
	{
		Material = Cast<UMaterialInterface>(UEditorAssetLibrary::LoadAsset(MaterialPath));
		if (!Material)
		{
			return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("material: no material at %s"), *MaterialPath),
				EMCPErrorCode::AssetNotFound, TEXT("Pass a Material or Material Instance content path, or omit `material`."));
		}
	}

	// ── Validate: grids ────────────────────────────────────────────────────
	TArray<uint32> Heights32, Visibility;
	FString HeightSource, VisibilitySource;
	if (!LandscapeCreateLoadGrid(Params, TEXT("heights"), TEXT("heightmap_path"), TEXT("heights"), Samples, 2, true, Heights32, HeightSource, Err)
		|| !LandscapeCreateLoadGrid(Params, TEXT("visibility"), TEXT("visibility_path"), TEXT("visibility"), Samples, 1, false, Visibility, VisibilitySource, Err))
	{
		return Err.ToResponse();
	}

	TArray<FLandscapeCreatePaintLayer> PaintLayers;
	const TArray<TSharedPtr<FJsonValue>>* LayerArr = nullptr;
	if (Params->TryGetArrayField(TEXT("paint_layers"), LayerArr) && LayerArr)
	{
		for (int32 i = 0; i < LayerArr->Num(); ++i)
		{
			const TSharedPtr<FJsonObject>* LayerObj = nullptr;
			const FString Where = FString::Printf(TEXT("paint_layers[%d]"), i);
			FString InfoPath;
			if (!(*LayerArr)[i].IsValid() || !(*LayerArr)[i]->TryGetObject(LayerObj) || !LayerObj || !(*LayerObj)->TryGetStringField(TEXT("layer_info_path"), InfoPath) || InfoPath.IsEmpty())
			{
				return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("%s needs `layer_info_path`"), *Where), EMCPErrorCode::InvalidArgument,
					TEXT("Each entry: {layer_info_path, weights_path | weights}. layer_info_path names an existing LandscapeLayerInfoObject asset."));
			}
			FLandscapeCreatePaintLayer Layer;
			Layer.LayerInfo = Cast<ULandscapeLayerInfoObject>(UEditorAssetLibrary::LoadAsset(InfoPath));
			if (!Layer.LayerInfo)
			{
				return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("%s: no LandscapeLayerInfoObject at %s"), *Where, *InfoPath),
					EMCPErrorCode::AssetNotFound, TEXT("Create the layer info asset first (editor Landscape mode, or Python AssetTools)."));
			}
			if (Layer.LayerInfo == ALandscapeProxy::VisibilityLayer)
			{
				return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("%s is the visibility layer"), *Where), EMCPErrorCode::InvalidArgument,
					TEXT("Holes go in `visibility_path` / `visibility`, not in paint_layers."));
			}
			for (const FLandscapeCreatePaintLayer& Other : PaintLayers)
			{
				if (Other.LayerInfo == Layer.LayerInfo || Other.LayerInfo->GetLayerName() == Layer.LayerInfo->GetLayerName())
				{
					return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("%s repeats layer %s"), *Where, *Layer.LayerInfo->GetLayerName().ToString()),
						EMCPErrorCode::InvalidArgument, TEXT("Give each layer once."));
				}
			}
			if (!LandscapeCreateLoadGrid(*LayerObj, Where, TEXT("weights_path"), TEXT("weights"), Samples, 1, true, Layer.Weights, Layer.Source, Err))
			{
				return Err.ToResponse();
			}
			PaintLayers.Add(MoveTemp(Layer));
		}
	}

	int32 GridSizeComponents = LandscapeCreateDefaultGridSizeComponents;
	Params->TryGetNumberField(TEXT("grid_size_components"), GridSizeComponents);
	if (GridSizeComponents < 1)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("grid_size_components must be >= 1"), EMCPErrorCode::OutOfRange,
			TEXT("Components per streaming proxy in a World Partition world (editor default 2)."));
	}
	ULandscapeSubsystem* Subsystem = World->GetSubsystem<ULandscapeSubsystem>();
	const bool bGridBased = Subsystem && Subsystem->IsGridBased();

	// ── Diff (shared by dry run and the real result) ───────────────────────
	uint32 RawMin = 65535, RawMax = 0;
	for (uint32 V : Heights32) { RawMin = FMath::Min(RawMin, V); RawMax = FMath::Max(RawMax, V); }
	int64 HoleVertices = 0;
	for (uint32 V : Visibility) { if (V > 170) ++HoleVertices; }   // > 170 = a collision hole (LandscapeEdit.cpp:1878-1883)
	auto RawToWorldZ = [&](uint32 Raw) { return Location.Z + ((double)Raw - 32768.0) / 128.0 * Scale.Z; };   // LandscapeDataAccess.h:13-31

	TSharedPtr<FJsonObject> Plan = MakeShared<FJsonObject>();
	Plan->SetStringField(TEXT("label"), Label);
	Plan->SetStringField(TEXT("level"), Level->GetOutermost()->GetName());
	Plan->SetNumberField(TEXT("width"), Width);
	Plan->SetNumberField(TEXT("height"), Height);
	Plan->SetNumberField(TEXT("quads_per_section"), Quads);
	Plan->SetNumberField(TEXT("sections_per_component"), Sections);
	Plan->SetNumberField(TEXT("component_size_quads"), ComponentQuads);
	Plan->SetNumberField(TEXT("components_x"), ComponentsX);
	Plan->SetNumberField(TEXT("components_y"), ComponentsY);
	Plan->SetBoolField(TEXT("layout_given"), GivenQuads > 0 && GivenSections > 0);
	Plan->SetObjectField(TEXT("location"), LandscapeCreateVecJson(Location));
	TSharedPtr<FJsonObject> RotJson = MakeShared<FJsonObject>();
	RotJson->SetNumberField(TEXT("pitch"), Rotation.Pitch);
	RotJson->SetNumberField(TEXT("yaw"), Rotation.Yaw);
	RotJson->SetNumberField(TEXT("roll"), Rotation.Roll);
	Plan->SetObjectField(TEXT("rotation"), RotJson);
	Plan->SetObjectField(TEXT("scale"), LandscapeCreateVecJson(Scale));
	Plan->SetNumberField(TEXT("extent_x_cm"), (Width - 1) * Scale.X);
	Plan->SetNumberField(TEXT("extent_y_cm"), (Height - 1) * Scale.Y);
	Plan->SetNumberField(TEXT("raw_min"), RawMin);
	Plan->SetNumberField(TEXT("raw_max"), RawMax);
	Plan->SetNumberField(TEXT("world_z_min"), RawToWorldZ(RawMin));
	Plan->SetNumberField(TEXT("world_z_max"), RawToWorldZ(RawMax));
	Plan->SetNumberField(TEXT("z_step_cm"), Scale.Z / 128.0);
	Plan->SetStringField(TEXT("heights_source"), HeightSource);
	Plan->SetStringField(TEXT("visibility_source"), VisibilitySource);
	Plan->SetNumberField(TEXT("hole_vertices"), (double)HoleVertices);
	Plan->SetStringField(TEXT("material"), Material ? Material->GetPathName() : FString());
	TArray<TSharedPtr<FJsonValue>> LayerNames;
	for (const FLandscapeCreatePaintLayer& L : PaintLayers)
	{
		LayerNames.Add(MakeShared<FJsonValueString>(L.LayerInfo->GetLayerName().ToString()));
	}
	Plan->SetArrayField(TEXT("paint_layers"), LayerNames);
	Plan->SetBoolField(TEXT("world_partition"), bGridBased);
	Plan->SetNumberField(TEXT("grid_size_components"), bGridBased ? GridSizeComponents : 0);

	if (FMCPCommonUtils::ParseDryRun(Params))
	{
		TSharedPtr<FJsonObject> Diff = MakeShared<FJsonObject>();
		TArray<TSharedPtr<FJsonValue>> Added;
		Added.Add(MakeShared<FJsonValueObject>(Plan));
		Diff->SetArrayField(TEXT("actors_added"), Added);
		return FMCPCommonUtils::CreateDryRunResponse(Diff);
	}

	// ── Apply ──────────────────────────────────────────────────────────────
	TArray<uint16> Heights;
	Heights.SetNumUninitialized(Heights32.Num());
	for (int32 i = 0; i < Heights32.Num(); ++i) { Heights[i] = (uint16)Heights32[i]; }

	TArray<FLandscapeImportLayerInfo> ImportLayers;
	if (Visibility.Num() > 0)
	{
		// The editor's import maps a layer named like the visibility layer to ALandscapeProxy::VisibilityLayer
		// (LandscapeEditorObject.cpp:719-721); Import then writes it with SetAlphaData (LandscapeEdit.cpp:3895-3910, the call at :3902).
		FLandscapeImportLayerInfo Vis(ALandscapeProxy::VisibilityLayer->GetLayerName());
		Vis.LayerInfo = ALandscapeProxy::VisibilityLayer;
		Vis.LayerData.SetNumUninitialized(Visibility.Num());
		for (int32 i = 0; i < Visibility.Num(); ++i) { Vis.LayerData[i] = (uint8)Visibility[i]; }
		ImportLayers.Add(MoveTemp(Vis));
	}
	for (const FLandscapeCreatePaintLayer& L : PaintLayers)
	{
		FLandscapeImportLayerInfo Info(L.LayerInfo->GetLayerName());
		Info.LayerInfo = L.LayerInfo;
		Info.LayerData.SetNumUninitialized(L.Weights.Num());
		for (int32 i = 0; i < L.Weights.Num(); ++i) { Info.LayerData[i] = (uint8)L.Weights[i]; }
		ImportLayers.Add(MoveTemp(Info));
	}

	TMap<FGuid, TArray<uint16>> HeightDataPerLayers;
	HeightDataPerLayers.Add(FGuid(), MoveTemp(Heights));
	TMap<FGuid, TArray<FLandscapeImportLayerInfo>> MaterialLayerDataPerLayers;
	MaterialLayerDataPerLayers.Add(FGuid(), MoveTemp(ImportLayers));   // Import checks both maps have the same keys (LandscapeEdit.cpp:3189)

	ALandscape* Landscape = nullptr;
	{
		const FScopedTransaction Transaction(NSLOCTEXT("UnrealMCP", "LandscapeCreateFromHeightmap", "MCP: Create Landscape From Heightmap"));
		FActorSpawnParameters SpawnParams;
		SpawnParams.OverrideLevel = Level;
		Landscape = World->SpawnActor<ALandscape>(Location, Rotation, SpawnParams);
		if (!Landscape)
		{
			return FMCPCommonUtils::CreateErrorResponse(TEXT("SpawnActor<ALandscape> returned null"), EMCPErrorCode::Internal,
				TEXT("Nothing was created. Check the editor log for the spawn failure."));
		}
		Landscape->LandscapeMaterial = Material;
		Landscape->SetActorRelativeScale3D(Scale);
		// NewLandscape.cpp:1214-1220: a static-lighting LOD that won't crash Lightmass.
		Landscape->StaticLightingLOD = FMath::DivideAndRoundUp(FMath::CeilLogTwo((Width * Height) / (2048 * 2048) + 1), (uint32)2);

		// ELandscapeImportAlphamapType::Additive, as the editor's landscape re-import does (LandscapeEdMode.cpp:3843).
		Landscape->Import(FGuid::NewGuid(), 0, 0, Width - 1, Height - 1, Sections, Quads, HeightDataPerLayers,
			HeightSource == TEXT("inline") ? TEXT("") : *HeightSource, MaterialLayerDataPerLayers,
			ELandscapeImportAlphamapType::Additive, TArrayView<const FLandscapeLayer>());

		Landscape->SetActorLabel(Label);
		if (ULandscapeInfo* Info = Landscape->GetLandscapeInfo())
		{
			Info->UpdateLayerInfoMap(Landscape);
			if (bGridBased)
			{
				Subsystem->ChangeGridSize(Info, (uint32)GridSizeComponents);   // NewLandscape.cpp:1276
			}
		}
	}

	ULandscapeInfo* Info = Landscape->GetLandscapeInfo();
	if (!Info)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Import left the landscape without a ULandscapeInfo"), EMCPErrorCode::Internal,
			FString::Printf(TEXT("The actor '%s' exists in the level; inspect it with landscape_inspect and the editor log before deleting it."), *Label));
	}

	// Merge the edit layers now (ALandscape::ForceLayersFullUpdate, LandscapeEditLayers.cpp:7674-7687), so the final
	// heightmap and collision hold the imported data before the read-back below.
	Landscape->ForceLayersFullUpdate();

	// ── Read back: the final heights must be the imported samples ──────────
	TArray<uint16> Back;
	Back.SetNumZeroed((int32)Samples);
	int32 X1 = 0, Y1 = 0, X2 = Width - 1, Y2 = Height - 1;
	{
		FLandscapeEditDataInterface EditData(Info, /*bUploadTextureChangesToGPU=*/false);
		EditData.GetHeightData(X1, Y1, X2, Y2, Back.GetData(), /*Stride=*/0);
	}
	const TArray<uint16>& Sent = HeightDataPerLayers.FindChecked(FGuid());
	int64 Mismatched = 0;
	int32 MaxAbsDiff = 0;
	for (int32 i = 0; i < Back.Num(); ++i)
	{
		const int32 D = FMath::Abs((int32)Back[i] - (int32)Sent[i]);
		if (D != 0) { ++Mismatched; MaxAbsDiff = FMath::Max(MaxAbsDiff, D); }
	}

	int32 ProxyCount = 0;
	Info->ForEachLandscapeProxy([&ProxyCount](ALandscapeProxy*) { ++ProxyCount; return true; });

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetBoolField(TEXT("success"), true);
	Result->SetBoolField(TEXT("created"), true);
	Result->SetStringField(TEXT("actor"), Landscape->GetActorLabel());
	Result->SetStringField(TEXT("internal_name"), Landscape->GetName());
	Result->SetStringField(TEXT("guid"), Landscape->GetLandscapeGuid().ToString());
	Result->SetObjectField(TEXT("plan"), Plan);
	Result->SetNumberField(TEXT("landscape_components"), Landscape->LandscapeComponents.Num());
	Result->SetNumberField(TEXT("proxies"), ProxyCount);
	TSharedPtr<FJsonObject> Readback = MakeShared<FJsonObject>();
	Readback->SetNumberField(TEXT("region_min_x"), X1);
	Readback->SetNumberField(TEXT("region_min_y"), Y1);
	Readback->SetNumberField(TEXT("region_max_x"), X2);
	Readback->SetNumberField(TEXT("region_max_y"), Y2);
	Readback->SetNumberField(TEXT("mismatched_samples"), (double)Mismatched);
	Readback->SetNumberField(TEXT("max_abs_raw_diff"), MaxAbsDiff);
	Readback->SetBoolField(TEXT("matches"), Mismatched == 0 && X1 == 0 && Y1 == 0 && X2 == Width - 1 && Y2 == Height - 1);
	Result->SetObjectField(TEXT("readback"), Readback);
	Result->SetBoolField(TEXT("saved"), false);
	Result->SetStringField(TEXT("persist"), TEXT("A level edit: save the level with level_save (World Partition: also the new external actor packages)."));
	return Result;
#endif // WITH_EDITOR
}
