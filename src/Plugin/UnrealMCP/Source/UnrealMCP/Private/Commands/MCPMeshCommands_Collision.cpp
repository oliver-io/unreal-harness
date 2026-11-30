// See MCPMeshCommands.cpp for the full file map.
//
// Collision-authoring commands for existing UStaticMesh assets:
//   - set_static_mesh_collision : add a fitted simple shape (box / sphere /
//     capsule / K-DOP) or run auto-convex decomposition, and/or set the
//     collision-trace flag (alone, keeping the authored geometry — GAP-113),
//     and save. Geometry goes through UStaticMeshEditorSubsystem — the same
//     entry points the Static Mesh Editor's Collision menu uses, so the editor
//     close/reopen + PostEditChange rebuild is handled engine-side; the flag
//     write does the same rebuild itself (ApplyMeshCollisionTraceFlag). dry_run
//     returns a before/after diff.
//   - get_static_mesh_collision : non-destructive read of a mesh's collision.

#include "Commands/MCPMeshCommands.h"
#include "Commands/MCPCommonUtils.h"

#include "Engine/StaticMesh.h"
#include "PhysicsEngine/BodySetup.h"
#include "PhysicsEngine/AggregateGeom.h"
#include "Components/StaticMeshComponent.h"
#include "UObject/UObjectIterator.h"
#include "EditorSupportDelegates.h"
#include "Subsystems/AssetEditorSubsystem.h"

// Static Mesh Editor scripting subsystem + the EScriptCollisionShapeType enum.
#include "StaticMeshEditorSubsystem.h"
#include "StaticMeshEditorSubsystemHelpers.h"

#include "EditorAssetLibrary.h"
#include "Editor.h"
#include "UObject/SavePackage.h"
#include "UObject/Package.h"
#include "Misc/PackageName.h"
#include "CoreGlobals.h" // GIsPlayInEditorWorld

// ─── helpers ─────────────────────────────────────────────────────────────────

namespace
{
	// NOTE: this mirrors the core MCPMeshCommands.cpp helper (both files map the same
	// small, stable string set). It is NAME-DISTINCT (…Local) because UE unity/jumbo builds merge
	// both .cpp files into one translation unit, where two identically-named anonymous-namespace
	// functions collide (C2084). Keep the two copies in sync — they cover identical flag strings.
	bool ParseCollisionTraceFlagLocal(const FString& In, TEnumAsByte<ECollisionTraceFlag>& Out, FString& OutError)
	{
		const FString Lower = In.ToLower();
		if (Lower == TEXT("default"))               { Out = CTF_UseDefault;          return true; }
		if (Lower == TEXT("simple_and_complex"))    { Out = CTF_UseSimpleAndComplex; return true; }
		if (Lower == TEXT("simple_as_complex"))     { Out = CTF_UseSimpleAsComplex;  return true; }
		if (Lower == TEXT("complex_as_simple"))     { Out = CTF_UseComplexAsSimple;  return true; }
		if (Lower == TEXT("use_complex_collision")) { Out = CTF_UseComplexAsSimple;  return true; }
		OutError = FString::Printf(TEXT("Unknown collision_trace_flag: '%s' (expected default | simple_and_complex | simple_as_complex | complex_as_simple | use_complex_collision)"), *In);
		return false;
	}

	/** Inverse of ParseCollisionTraceFlag — for read/response payloads. */
	FString CollisionTraceFlagToString(TEnumAsByte<ECollisionTraceFlag> Flag)
	{
		switch (Flag)
		{
		case CTF_UseDefault:          return TEXT("default");
		case CTF_UseSimpleAndComplex: return TEXT("simple_and_complex");
		case CTF_UseSimpleAsComplex:  return TEXT("simple_as_complex");
		case CTF_UseComplexAsSimple:  return TEXT("complex_as_simple");
		default:                      return TEXT("unknown");
		}
	}

	/**
	 * Map a string to a simple-collision EScriptCollisionShapeType. Returns true
	 * for the fitted simple shapes; false for the non-simple sentinels "convex" /
	 * "none" (the caller dispatches those to the convex-decomposition / remove
	 * paths) and for genuinely unknown values.
	 */
	bool ParseSimpleShapeType(const FString& In, EScriptCollisionShapeType& Out)
	{
		const FString Lower = In.ToLower();
		if (Lower == TEXT("box"))      { Out = EScriptCollisionShapeType::Box;      return true; }
		if (Lower == TEXT("sphere"))   { Out = EScriptCollisionShapeType::Sphere;   return true; }
		if (Lower == TEXT("capsule"))  { Out = EScriptCollisionShapeType::Capsule;  return true; }
		if (Lower == TEXT("kdop10_x")) { Out = EScriptCollisionShapeType::NDOP10_X; return true; }
		if (Lower == TEXT("kdop10_y")) { Out = EScriptCollisionShapeType::NDOP10_Y; return true; }
		if (Lower == TEXT("kdop10_z")) { Out = EScriptCollisionShapeType::NDOP10_Z; return true; }
		if (Lower == TEXT("kdop18"))   { Out = EScriptCollisionShapeType::NDOP18;   return true; }
		if (Lower == TEXT("kdop26"))   { Out = EScriptCollisionShapeType::NDOP26;   return true; }
		return false;
	}

	/** Resolve a UStaticMesh from a /Game- or plugin-content object/package path. */
	UStaticMesh* ResolveStaticMesh(const FString& AssetPath)
	{
		UObject* Loaded = UEditorAssetLibrary::LoadAsset(AssetPath);
		return Cast<UStaticMesh>(Loaded);
	}

	/** Save the package a static mesh lives in. Returns false (with reason) on failure. */
	bool SaveStaticMeshPackage(UStaticMesh* Mesh, FString& OutError)
	{
		UPackage* Pkg = Mesh ? Mesh->GetPackage() : nullptr;
		if (!Pkg)
		{
			OutError = TEXT("static mesh has no package");
			return false;
		}
		Mesh->MarkPackageDirty();
		const FString PackageFileName = FPackageName::LongPackageNameToFilename(
			Pkg->GetName(), FPackageName::GetAssetPackageExtension());
		FSavePackageArgs SaveArgs;
		SaveArgs.TopLevelFlags = RF_Public | RF_Standalone;
		SaveArgs.SaveFlags     = SAVE_NoError;
		if (!UPackage::SavePackage(Pkg, Mesh, *PackageFileName, SaveArgs))
		{
			OutError = FString::Printf(TEXT("SavePackage failed for %s"), *PackageFileName);
			return false;
		}
		return true;
	}

	/** The collision state mesh_set_collision reports before/after (dry-run diff + apply result). */
	struct FMeshCollisionSnapshot
	{
		bool bHasBodySetup = false;
		TEnumAsByte<ECollisionTraceFlag> TraceFlag = CTF_UseDefault;
		int32 Boxes = 0;
		int32 Spheres = 0;
		int32 Capsules = 0;
		int32 Convexes = 0;
		/** False for a predicted auto-convex result: the hull count is decided by the decomposition. */
		bool bConvexKnown = true;
	};

	/** Read straight from the body setup (the subsystem getters refuse during PIE, GAP-109). */
	FMeshCollisionSnapshot ReadMeshCollisionSnapshot(const UStaticMesh* Mesh)
	{
		FMeshCollisionSnapshot S;
		const UBodySetup* BodySetup = Mesh ? Mesh->GetBodySetup() : nullptr;
		if (!BodySetup)
		{
			return S;
		}
		S.bHasBodySetup = true;
		S.TraceFlag     = BodySetup->CollisionTraceFlag;
		S.Boxes         = BodySetup->AggGeom.BoxElems.Num();
		S.Spheres       = BodySetup->AggGeom.SphereElems.Num();
		S.Capsules      = BodySetup->AggGeom.SphylElems.Num();
		S.Convexes      = BodySetup->AggGeom.ConvexElems.Num();
		return S;
	}

	TSharedPtr<FJsonObject> MeshCollisionSnapshotToJson(const FMeshCollisionSnapshot& S)
	{
		TSharedPtr<FJsonObject> O = MakeShared<FJsonObject>();
		O->SetBoolField  (TEXT("has_body_setup"),       S.bHasBodySetup);
		O->SetStringField(TEXT("collision_trace_flag"), CollisionTraceFlagToString(S.TraceFlag));
		O->SetNumberField(TEXT("box_count"),            S.Boxes);
		O->SetNumberField(TEXT("sphere_count"),         S.Spheres);
		O->SetNumberField(TEXT("capsule_count"),        S.Capsules);
		if (S.bConvexKnown) { O->SetNumberField(TEXT("convex_count"), S.Convexes); }
		else                { O->SetField(TEXT("convex_count"), MakeShared<FJsonValueNull>()); }
		return O;
	}

	/** One `changes[]` entry per snapshot field that differs ({path, before, after}). */
	void AppendMeshCollisionChanges(const TSharedPtr<FJsonObject>& Before, const TSharedPtr<FJsonObject>& After,
		TArray<TSharedPtr<FJsonValue>>& OutChanges)
	{
		static const TCHAR* const Keys[] = { TEXT("has_body_setup"), TEXT("collision_trace_flag"), TEXT("box_count"),
		                                     TEXT("sphere_count"), TEXT("capsule_count"), TEXT("convex_count") };
		for (const TCHAR* Key : Keys)
		{
			const TSharedPtr<FJsonValue> B = Before->TryGetField(Key);
			const TSharedPtr<FJsonValue> A = After->TryGetField(Key);
			if (!B.IsValid() || !A.IsValid())
			{
				continue;
			}
			bool bSame = B->Type == A->Type;
			if (bSame)
			{
				switch (B->Type)
				{
				case EJson::String:  bSame = B->AsString() == A->AsString(); break;
				case EJson::Number:  bSame = B->AsNumber() == A->AsNumber(); break;
				case EJson::Boolean: bSame = B->AsBool()   == A->AsBool();   break;
				default:             break; // null == null
				}
			}
			if (bSame)
			{
				continue;
			}
			TSharedPtr<FJsonObject> C = MakeShared<FJsonObject>();
			C->SetStringField(TEXT("path"), Key);
			C->SetField(TEXT("before"), B);
			C->SetField(TEXT("after"), A);
			OutChanges.Add(MakeShared<FJsonValueObject>(C));
		}
	}

	/**
	 * Write the body-setup collision trace flag and rebuild what depends on it. The cooked
	 * physics data is keyed on the flag (UBodySetup's DDC key hashes GetCollisionTraceFlag),
	 * so a bare field write leaves the old cook in place until something else invalidates it.
	 * The sequence follows the engine's own collision edits (UE 5.7):
	 *   - StaticMeshEditorSubsystem.cpp RemoveCollisionsWithNotification: close the asset's
	 *     editor, Modify, mutate, RefreshCollisionChange, StaticMesh->PostEditChange, reopen.
	 *   - StaticMesh.cpp PostEditChangeProperty (ComplexCollisionMesh / physical-material
	 *     masks): BodySetup->InvalidatePhysicsData() + CreatePhysicsMeshes().
	 *   - GeomFitUtils.cpp RefreshCollisionChange (an UnrealEd-private header, so inlined):
	 *     CreateNavCollision(true), RecreatePhysicsState on every component already using the
	 *     mesh, redraw the viewports.
	 */
	void ApplyMeshCollisionTraceFlag(UStaticMesh* Mesh, TEnumAsByte<ECollisionTraceFlag> TraceFlag)
	{
		UAssetEditorSubsystem* AssetEditors = GEditor ? GEditor->GetEditorSubsystem<UAssetEditorSubsystem>() : nullptr;
		const bool bWasOpen = AssetEditors && AssetEditors->FindEditorForAsset(Mesh, false) != nullptr;
		if (bWasOpen)
		{
			AssetEditors->CloseAllEditorsForAsset(Mesh);
		}

		Mesh->Modify();
		if (!Mesh->GetBodySetup())
		{
			Mesh->CreateBodySetup();
		}
		if (UBodySetup* BodySetup = Mesh->GetBodySetup())
		{
			BodySetup->Modify();
			BodySetup->CollisionTraceFlag = TraceFlag;
			BodySetup->InvalidatePhysicsData();
			BodySetup->CreatePhysicsMeshes();
		}

		Mesh->CreateNavCollision(/*bIsUpdate=*/true);
		for (TObjectIterator<UStaticMeshComponent> It; It; ++It)
		{
			UStaticMeshComponent* Component = *It;
			if (Component && Component->GetStaticMesh() == Mesh && Component->IsPhysicsStateCreated())
			{
				Component->RecreatePhysicsState();
			}
		}

		Mesh->PostEditChange();
		Mesh->MarkPackageDirty();
		FEditorSupportDelegates::RedrawAllViewports.Broadcast();

		if (bWasOpen)
		{
			AssetEditors->OpenEditorForAsset(Mesh);
		}
	}
}

// ─── set_static_mesh_collision ──────────────────────────────────────────────
//
// Two independent, optional changes — at least one is required:
//   - `shape`               : the simple geometry (fit a primitive / K-DOP, auto-convex, or
//                             remove all). Omitted or "" = KEEP the authored geometry (GAP-113).
//   - `collision_trace_flag`: the body-setup complexity. Omitted or "" = keep it.
// `dry_run` runs every validation and returns diff {before, after, changes[], geometry,
// would_save} — the trace flag and the per-type shape counts — without touching the mesh.

TSharedPtr<FJsonObject> FMCPMeshCommands::HandleSetStaticMeshCollision(const TSharedPtr<FJsonObject>& Params)
{
	if (!Params.IsValid())
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("Missing params"),
			EMCPErrorCode::InvalidArgument,
			TEXT("This handler requires a params object with `asset_path` (path to a UStaticMesh) and at least one of `shape` / `collision_trace_flag`."));
	}

	// ── Required params ──
	FString AssetPath, ShapeStr, TraceFlagStr;
	if (!Params->TryGetStringField(TEXT("asset_path"), AssetPath) || AssetPath.IsEmpty())
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("Missing required param: asset_path"),
			EMCPErrorCode::InvalidArgument,
			TEXT("`asset_path` is required (string) — the object/package path to an existing UStaticMesh, e.g. `/Game/Meshes/SM_Rock_1`. Use `list_assets` with `asset_type='StaticMesh'` to discover."));
	}
	Params->TryGetStringField(TEXT("shape"), ShapeStr);
	Params->TryGetStringField(TEXT("collision_trace_flag"), TraceFlagStr);
	const bool bHasShape     = !ShapeStr.IsEmpty();
	const bool bHasTraceFlag = !TraceFlagStr.IsEmpty();
	if (!bHasShape && !bHasTraceFlag)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("Nothing to change: pass `shape` and/or `collision_trace_flag`"),
			EMCPErrorCode::InvalidArgument,
			TEXT("`shape` (box | sphere | capsule | kdop10_x | kdop10_y | kdop10_z | kdop18 | kdop26 | convex | none) replaces or adds simple geometry; `collision_trace_flag` (default | simple_and_complex | simple_as_complex | complex_as_simple) sets the body-setup complexity. Pass only `collision_trace_flag` to change the complexity and keep the authored simple collision as it is."));
	}

	// Engine content is read-only-by-policy — refuse to mutate it.
	if (AssetPath.StartsWith(TEXT("/Engine/")))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("Refusing to author collision on engine content"),
			EMCPErrorCode::InvalidPath,
			TEXT("`asset_path` points at `/Engine/` content. Authoring collision mutates and re-saves the asset; engine content must not be modified. Duplicate the mesh into project (`/Game/...`) or plugin content first."));
	}

	// ── Optional params ──
	const bool  bReplaceExisting = Params->HasField(TEXT("replace_existing")) ? Params->GetBoolField  (TEXT("replace_existing")) : true;
	const int32 HullCount        = Params->HasField(TEXT("hull_count"))       ? Params->GetIntegerField(TEXT("hull_count"))       : 4;
	const int32 MaxHullVerts     = Params->HasField(TEXT("max_hull_verts"))   ? Params->GetIntegerField(TEXT("max_hull_verts"))   : 16;
	const int32 HullPrecision    = Params->HasField(TEXT("hull_precision"))   ? Params->GetIntegerField(TEXT("hull_precision"))   : 100000;
	const bool  bSave            = Params->HasField(TEXT("save"))             ? Params->GetBoolField  (TEXT("save"))             : true;

	TEnumAsByte<ECollisionTraceFlag> TraceFlag = CTF_UseDefault;
	if (bHasTraceFlag)
	{
		FString TraceErr;
		if (!ParseCollisionTraceFlagLocal(TraceFlagStr, TraceFlag, TraceErr))
		{
			return FMCPCommonUtils::CreateErrorResponse(
				TraceErr,
				EMCPErrorCode::InvalidArgument,
				TEXT("`collision_trace_flag` must be: default | simple_and_complex | simple_as_complex | complex_as_simple. `simple_and_complex` (the usual cheap-correct choice) makes simple-shape queries hit the authored hull while only explicit complex/line traces touch the triangle mesh."));
		}
	}

	// ── Classify the shape (validation only — nothing is applied yet) ──
	const FString ShapeLower = ShapeStr.ToLower();
	EScriptCollisionShapeType ShapeType = EScriptCollisionShapeType::Box;
	const bool bIsSimpleShape = bHasShape && ParseSimpleShapeType(ShapeStr, ShapeType);
	const bool bIsConvex      = bHasShape && ShapeLower == TEXT("convex");
	const bool bIsNone        = bHasShape && ShapeLower == TEXT("none");
	if (bHasShape && !bIsSimpleShape && !bIsConvex && !bIsNone)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("Unknown shape: '%s'"), *ShapeStr),
			EMCPErrorCode::InvalidArgument,
			TEXT("`shape` must be one of: box | sphere | capsule | kdop10_x | kdop10_y | kdop10_z | kdop18 | kdop26 | convex | none — or omitted to keep the existing simple collision (a `collision_trace_flag`-only change)."));
	}

	// ── Resolve subsystem + mesh ──
	UStaticMeshEditorSubsystem* SMSubsystem = GEditor ? GEditor->GetEditorSubsystem<UStaticMeshEditorSubsystem>() : nullptr;
	if (!SMSubsystem)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("UStaticMeshEditorSubsystem unavailable"),
			EMCPErrorCode::Internal,
			TEXT("GEditor->GetEditorSubsystem<UStaticMeshEditorSubsystem>() returned null. The editor is mid-startup/shutdown, or the StaticMeshEditor module failed to load. Retry once the editor is interactive."));
	}

	UStaticMesh* Mesh = ResolveStaticMesh(AssetPath);
	if (!Mesh)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("Could not load a UStaticMesh at: %s"), *AssetPath),
			EMCPErrorCode::AssetNotFound,
			TEXT("`asset_path` did not resolve to a UStaticMesh. Verify the path (object/package path, case-sensitive) and that the asset is a static mesh. Use `list_assets` with `asset_type='StaticMesh'`."));
	}

	// The subsystem's collision ops bail out (return INDEX_NONE / false) when a PIE
	// session is live — surface that up front rather than as an opaque failure.
	if (GEditor->PlayWorld != nullptr || GIsPlayInEditorWorld)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("Cannot author collision while a PIE session is active"),
			EMCPErrorCode::InvalidArgument,
			TEXT("UStaticMeshEditorSubsystem collision edits require the editor to not be in Play-In-Editor. Stop PIE (`stop_pie`) and retry."));
	}

	// Simple-shape fitting reads the LOD0 mesh description: GenerateBoxAsSimpleCollision
	// dereferences GetMeshDescription(0)->ComputeBoundingBox() and the sphere/capsule/K-DOP
	// variants check(MeshDescription) — both hard-crash when GetMeshDescription(0) returns
	// null (description-less / Nanite-source-stripped meshes). Auto-convex needs it too (the
	// subsystem silently skips such meshes -> false). A trace-flag-only change does not.
	if ((bIsSimpleShape || bIsConvex) && !Mesh->IsMeshDescriptionValid(0))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("Mesh %s has no valid LOD0 mesh description — %s cannot run"), *AssetPath,
				bIsConvex ? TEXT("convex decomposition") : TEXT("simple-shape collision fitting")),
			EMCPErrorCode::InvalidArgument,
			TEXT("Fitting a simple shape (box/sphere/capsule/kdop*) or running auto-convex reads the build-time LOD0 mesh description. Meshes imported without one (or Nanite source-stripped) can't be fitted. Re-import the mesh keeping its source geometry, use shape `none` to clear collision, or omit `shape` to change only `collision_trace_flag`."));
	}
	if (bIsConvex && (HullCount <= 0 || HullPrecision <= 0))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("convex requires hull_count > 0 and hull_precision > 0"),
			EMCPErrorCode::InvalidArgument,
			TEXT("`hull_count` (max convex pieces) and `hull_precision` (voxel resolution) must be positive. Defaults: hull_count=4, max_hull_verts=16, hull_precision=100000."));
	}

	const FMeshCollisionSnapshot Before = ReadMeshCollisionSnapshot(Mesh);
	const TCHAR* Geometry =
		!bHasShape       ? TEXT("kept") :
		bIsNone          ? TEXT("removed") :
		bIsConvex        ? TEXT("decomposed") :
		bReplaceExisting ? TEXT("replaced") : TEXT("added");

	// ── Dry run: every validation above has run; predict the after-state, change nothing ──
	if (FMCPCommonUtils::ParseDryRun(Params))
	{
		FMeshCollisionSnapshot After = Before;
		if (bHasTraceFlag)
		{
			After.bHasBodySetup = true; // the flag write creates a body setup if missing
			After.TraceFlag = TraceFlag;
		}
		if (bIsNone || bIsConvex || (bIsSimpleShape && bReplaceExisting))
		{
			// RemoveCollisions → UBodySetup::RemoveSimpleCollision empties every element
			// array; SetConvexDecompositionCollisions removes the existing collision first too.
			After.Boxes = After.Spheres = After.Capsules = After.Convexes = 0;
		}
		if (bIsConvex)
		{
			After.bHasBodySetup = true;
			After.bConvexKnown = false; // up to hull_count — decided by the decomposition
		}
		else if (bIsSimpleShape)
		{
			After.bHasBodySetup = true;
			switch (ShapeType)
			{
			case EScriptCollisionShapeType::Box:     ++After.Boxes;    break;
			case EScriptCollisionShapeType::Sphere:  ++After.Spheres;  break;
			case EScriptCollisionShapeType::Capsule: ++After.Capsules; break;
			default:                                 ++After.Convexes; break; // a K-DOP is one convex element
			}
		}

		const TSharedPtr<FJsonObject> BeforeJson = MeshCollisionSnapshotToJson(Before);
		const TSharedPtr<FJsonObject> AfterJson  = MeshCollisionSnapshotToJson(After);
		TArray<TSharedPtr<FJsonValue>> Changes;
		AppendMeshCollisionChanges(BeforeJson, AfterJson, Changes);

		TSharedPtr<FJsonObject> Diff = MakeShared<FJsonObject>();
		Diff->SetStringField(TEXT("asset_path"), Mesh->GetPathName());
		Diff->SetStringField(TEXT("geometry"),   Geometry);
		Diff->SetObjectField(TEXT("before"),     BeforeJson);
		Diff->SetObjectField(TEXT("after"),      AfterJson);
		Diff->SetArrayField (TEXT("changes"),    Changes);
		Diff->SetBoolField  (TEXT("would_save"), bSave);
		if (bIsConvex)
		{
			Diff->SetNumberField(TEXT("convex_count_max"), HullCount);
		}
		return FMCPCommonUtils::CreateDryRunResponse(Diff);
	}

	// ── Apply the geometry change (none when `shape` is omitted) ──
	if (bIsSimpleShape)
	{
		// "Add [...] Simplified Collision" stacks by default — remove first so the
		// requested shape replaces rather than accumulates (unless explicitly opted out).
		if (bReplaceExisting)
		{
			SMSubsystem->RemoveCollisions(Mesh);
		}
		const int32 PrimIndex = SMSubsystem->AddSimpleCollisions(Mesh, ShapeType);
		if (PrimIndex < 0)
		{
			return FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("AddSimpleCollisions(%s) failed for %s"), *ShapeStr, *AssetPath),
				EMCPErrorCode::Internal,
				TEXT("UStaticMeshEditorSubsystem::AddSimpleCollisions returned a negative index. Check the editor log (LogStaticMeshEditorSubsystem) — the mesh may have no render data or be in an invalid state."));
		}
	}
	else if (bIsConvex)
	{
		// Auto Convex Collision. The subsystem removes the existing collision itself.
		if (!SMSubsystem->SetConvexDecompositionCollisions(Mesh, HullCount, MaxHullVerts, HullPrecision))
		{
			return FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("SetConvexDecompositionCollisions failed for %s"), *AssetPath),
				EMCPErrorCode::Internal,
				TEXT("UStaticMeshEditorSubsystem::SetConvexDecompositionCollisions returned false. Check the editor log (LogStaticMeshEditorSubsystem) for the cause — typically degenerate geometry or an invalid mesh description."));
		}
	}
	else if (bIsNone)
	{
		SMSubsystem->RemoveCollisions(Mesh);
	}

	// ── Optional trace-flag write, with the physics rebuild the flag needs ──
	if (bHasTraceFlag)
	{
		ApplyMeshCollisionTraceFlag(Mesh, TraceFlag);
	}
	// Dirty in every case, so a save:false change is still picked up by asset_save.
	Mesh->MarkPackageDirty();

	// ── Persist ──
	bool bSaved = false;
	if (bSave)
	{
		FString SaveErr;
		bSaved = SaveStaticMeshPackage(Mesh, SaveErr);
		if (!bSaved)
		{
			return FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("Collision authored but save failed: %s"), *SaveErr),
				EMCPErrorCode::Internal,
				TEXT("The collision change applied in-memory but the package could not be saved. Common causes: file locked, source-control checkout, or read-only filesystem. Resolve and re-run with the same params (idempotent for a fixed shape + replace_existing=true, or a trace-flag-only change), or save the asset manually in-editor."));
		}
	}

	// ── Build response ──
	const FMeshCollisionSnapshot After = ReadMeshCollisionSnapshot(Mesh);
	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetBoolField  (TEXT("success"),                 true);
	Result->SetStringField(TEXT("asset_path"),              Mesh->GetPathName());
	if (bHasShape) { Result->SetStringField(TEXT("shape"), ShapeLower); }
	else           { Result->SetField(TEXT("shape"), MakeShared<FJsonValueNull>()); }
	Result->SetStringField(TEXT("geometry"),                Geometry);
	Result->SetNumberField(TEXT("simple_collision_count"),  SMSubsystem->GetSimpleCollisionCount(Mesh));
	Result->SetNumberField(TEXT("convex_collision_count"),  SMSubsystem->GetConvexCollisionCount(Mesh));
	Result->SetNumberField(TEXT("box_count"),               After.Boxes);
	Result->SetNumberField(TEXT("sphere_count"),            After.Spheres);
	Result->SetNumberField(TEXT("capsule_count"),           After.Capsules);
	Result->SetNumberField(TEXT("convex_count"),            After.Convexes);
	Result->SetStringField(TEXT("collision_complexity"),    CollisionTraceFlagToString(SMSubsystem->GetCollisionComplexity(Mesh)));
	Result->SetObjectField(TEXT("before"),                  MeshCollisionSnapshotToJson(Before));
	Result->SetBoolField  (TEXT("saved"),                   bSaved);
	if (bHasTraceFlag)
	{
		Result->SetStringField(TEXT("collision_trace_flag"), CollisionTraceFlagToString(TraceFlag));
	}
	return Result;
}

// ─── get_static_mesh_collision ──────────────────────────────────────────────

TSharedPtr<FJsonObject> FMCPMeshCommands::HandleGetStaticMeshCollision(const TSharedPtr<FJsonObject>& Params)
{
	FString AssetPath;
	if (!Params.IsValid() || !Params->TryGetStringField(TEXT("asset_path"), AssetPath) || AssetPath.IsEmpty())
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("Missing required param: asset_path"),
			EMCPErrorCode::InvalidArgument,
			TEXT("`asset_path` is required (string) — the object/package path to an existing UStaticMesh, e.g. `/Game/Meshes/SM_Rock_1`."));
	}

	UStaticMeshEditorSubsystem* SMSubsystem = GEditor ? GEditor->GetEditorSubsystem<UStaticMeshEditorSubsystem>() : nullptr;
	if (!SMSubsystem)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("UStaticMeshEditorSubsystem unavailable"),
			EMCPErrorCode::Internal,
			TEXT("GEditor->GetEditorSubsystem<UStaticMeshEditorSubsystem>() returned null. Retry once the editor is interactive."));
	}

	UStaticMesh* Mesh = ResolveStaticMesh(AssetPath);
	if (!Mesh)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("Could not load a UStaticMesh at: %s"), *AssetPath),
			EMCPErrorCode::AssetNotFound,
			TEXT("`asset_path` did not resolve to a UStaticMesh. Verify the path and that the asset is a static mesh."));
	}

	UBodySetup* BodySetup = Mesh->GetBodySetup();

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetBoolField  (TEXT("success"),                 true);
	Result->SetStringField(TEXT("asset_path"),              Mesh->GetPathName());
	Result->SetBoolField  (TEXT("has_body_setup"),          BodySetup != nullptr);
	Result->SetStringField(TEXT("collision_complexity"),    CollisionTraceFlagToString(SMSubsystem->GetCollisionComplexity(Mesh)));
	Result->SetNumberField(TEXT("simple_collision_count"),  SMSubsystem->GetSimpleCollisionCount(Mesh));
	Result->SetNumberField(TEXT("convex_collision_count"),  SMSubsystem->GetConvexCollisionCount(Mesh));
	if (BodySetup)
	{
		const FKAggregateGeom& Agg = BodySetup->AggGeom;
		Result->SetNumberField(TEXT("box_count"),     Agg.BoxElems.Num());
		Result->SetNumberField(TEXT("sphere_count"),  Agg.SphereElems.Num());
		Result->SetNumberField(TEXT("capsule_count"), Agg.SphylElems.Num());
		Result->SetNumberField(TEXT("convex_count"),  Agg.ConvexElems.Num());
	}
	else
	{
		Result->SetNumberField(TEXT("box_count"),     0);
		Result->SetNumberField(TEXT("sphere_count"),  0);
		Result->SetNumberField(TEXT("capsule_count"), 0);
		Result->SetNumberField(TEXT("convex_count"),  0);
	}
	return Result;
}
