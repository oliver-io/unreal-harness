// Satellite of MCPSkeletalMeshCommands.cpp (dispatch lives there) — the
// `anim_skeletal_mesh_set_skeleton` handler: assign an EXISTING USkeleton to a
// USkeletalMesh after a strict bone-compatibility gate. The Skeleton asset is
// never modified (no MergeBonesToBoneTree / MergeAllBonesToBoneTree).
//
// Engine path followed: the editor's "Assign Skeleton" asset action
// (Engine/Plugins/Editor/EngineAssetDefinitions/Source/Private/Animation/
// SkeletalMeshUtilities.cpp:416-489, AssignSkeletonToMesh) refuses cooked
// packages (:418), merges missing bones into the Skeleton (:453 — deliberately
// NOT done here: the gate refuses instead), then SetSkeleton + MarkPackageDirty
// (:457-461). This handler adds the repo's mutation contract around the set
// (Modify → PreEditChange → set → PostEditChangeProperty → MarkPackageDirty,
// docs/USAGE.md §3.1) and an optional save of the mesh's package only.

#include "Commands/MCPSkeletalMeshCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "Engine/SkeletalMesh.h"
#include "Animation/Skeleton.h"
#include "ReferenceSkeleton.h"
#include "EditorAssetLibrary.h"
#include "AssetCompilingManager.h"
#include "UObject/Package.h"
#include "UObject/UnrealType.h"

static constexpr int32 SetSkeletonMaxReportedMismatches = 10;

static FString SetSkeletonPathOrEmpty(const UObject* Obj)
{
	return Obj ? Obj->GetPathName() : FString();
}

static void SetSkeletonSetPathOrNull(const TSharedPtr<FJsonObject>& Obj, const TCHAR* Field, const UObject* Value)
{
	if (Value)
	{
		Obj->SetStringField(Field, Value->GetPathName());
	}
	else
	{
		Obj->SetField(Field, MakeShared<FJsonValueNull>());
	}
}

/** Load `Params[Field]` as a T; on failure fill the structured error and return nullptr. */
template <typename T>
static T* SetSkeletonLoadTyped(const TSharedPtr<FJsonObject>& Params, const TCHAR* Field, const TCHAR* ClassLabel,
	FString& OutPath, FString& OutError, EMCPErrorCode& OutCode, FString& OutHint)
{
	if (!Params.IsValid() || !Params->TryGetStringField(Field, OutPath) || OutPath.IsEmpty())
	{
		OutError = FString::Printf(TEXT("Missing required param: %s"), Field);
		OutCode = EMCPErrorCode::InvalidArgument;
		OutHint = FString::Printf(TEXT("`%s` is required: the full content path of a %s, e.g. /Game/Folder/Asset."), Field, ClassLabel);
		return nullptr;
	}
	UObject* Loaded = UEditorAssetLibrary::LoadAsset(OutPath);
	if (!Loaded)
	{
		OutError = FString::Printf(TEXT("%s: no asset at %s"), Field, *OutPath);
		OutCode = EMCPErrorCode::AssetNotFound;
		OutHint = FString::Printf(TEXT("Check the path (case-sensitive, /Game/... form). `asset_list` with class_filter '%s' lists candidates."), ClassLabel);
		return nullptr;
	}
	T* Typed = Cast<T>(Loaded);
	if (!Typed)
	{
		OutError = FString::Printf(TEXT("%s: %s is a %s, not a %s"), Field, *OutPath, *Loaded->GetClass()->GetName(), ClassLabel);
		OutCode = EMCPErrorCode::UnsupportedClass;
		OutHint = FString::Printf(TEXT("`%s` must name a %s asset."), Field, ClassLabel);
		return nullptr;
	}
	return Typed;
}

static FName SetSkeletonRawParentName(const FReferenceSkeleton& Ref, int32 RawIndex)
{
	const int32 ParentIndex = Ref.GetRawParentIndex(RawIndex);
	return ParentIndex == INDEX_NONE ? NAME_None : Ref.GetRawRefBoneInfo()[ParentIndex].Name;
}

static TSharedPtr<FJsonValue> SetSkeletonNameOrNull(FName Name)
{
	return Name == NAME_None ? TSharedPtr<FJsonValue>(MakeShared<FJsonValueNull>())
	                         : TSharedPtr<FJsonValue>(MakeShared<FJsonValueString>(Name.ToString()));
}

/**
 * The compatibility gate. Two checks, both must pass:
 *  1. strict (this handler): every RAW bone of the mesh's reference skeleton exists in
 *     the Skeleton's raw reference skeleton, and its parent bone has the same name
 *     (root: no parent on either side). A mesh with no bones fails.
 *  2. engine: USkeleton::IsCompatibleMesh(Mesh, bDoParentChainCheck=true)
 *     (Skeleton.h:771, Skeleton.cpp:640-713). Looser than (1) — it accepts a mesh bone
 *     missing from the Skeleton when an ancestor matches — so it is run in addition, never
 *     instead.
 * Writes the `gate` object; returns whether the gate passed.
 */
static bool SetSkeletonRunGate(const USkeletalMesh* Mesh, const USkeleton* Skeleton, TSharedPtr<FJsonObject>& OutGate)
{
	const FReferenceSkeleton& MeshRef = Mesh->GetRefSkeleton();
	const FReferenceSkeleton& SkelRef = Skeleton->GetReferenceSkeleton();
	const int32 MeshBones = MeshRef.GetRawBoneNum();
	const int32 SkelBones = SkelRef.GetRawBoneNum();

	int32 MismatchCount = 0;
	TArray<TSharedPtr<FJsonValue>> FirstMismatches;
	for (int32 i = 0; i < MeshBones; ++i)
	{
		const FName Bone = MeshRef.GetRawRefBoneInfo()[i].Name;
		const FName MeshParent = SetSkeletonRawParentName(MeshRef, i);
		const int32 SkelIndex = SkelRef.FindRawBoneIndex(Bone);
		FString Reason;
		FName SkelParent = NAME_None;
		if (SkelIndex == INDEX_NONE)
		{
			Reason = TEXT("missing_in_skeleton");
		}
		else
		{
			SkelParent = SetSkeletonRawParentName(SkelRef, SkelIndex);
			if (SkelParent != MeshParent)
			{
				Reason = TEXT("parent_differs");
			}
		}
		if (Reason.IsEmpty())
		{
			continue;
		}
		++MismatchCount;
		if (FirstMismatches.Num() < SetSkeletonMaxReportedMismatches)
		{
			TSharedPtr<FJsonObject> M = MakeShared<FJsonObject>();
			M->SetStringField(TEXT("bone"), Bone.ToString());
			M->SetNumberField(TEXT("mesh_bone_index"), i);
			M->SetStringField(TEXT("reason"), Reason);
			M->SetField(TEXT("mesh_parent"), SetSkeletonNameOrNull(MeshParent));
			if (SkelIndex != INDEX_NONE)
			{
				M->SetField(TEXT("skeleton_parent"), SetSkeletonNameOrNull(SkelParent));
			}
			FirstMismatches.Add(MakeShared<FJsonValueObject>(M));
		}
	}
	const bool bStrictPass = MeshBones > 0 && MismatchCount == 0;
	const bool bEnginePass = Skeleton->IsCompatibleMesh(Mesh, /*bDoParentChainCheck=*/true);

	TSharedPtr<FJsonObject> Strict = MakeShared<FJsonObject>();
	Strict->SetStringField(TEXT("name"), TEXT("strict_bone_and_parent_name_match"));
	Strict->SetBoolField(TEXT("passed"), bStrictPass);
	Strict->SetNumberField(TEXT("mismatch_count"), MismatchCount);
	Strict->SetArrayField(TEXT("first_mismatches"), FirstMismatches);
	if (MeshBones == 0)
	{
		Strict->SetStringField(TEXT("reason"), TEXT("the mesh's reference skeleton has no bones"));
	}

	TSharedPtr<FJsonObject> Engine = MakeShared<FJsonObject>();
	Engine->SetStringField(TEXT("name"), TEXT("USkeleton::IsCompatibleMesh(bDoParentChainCheck=true)"));
	Engine->SetBoolField(TEXT("passed"), bEnginePass);

	TArray<TSharedPtr<FJsonValue>> Checks;
	Checks.Add(MakeShared<FJsonValueObject>(Strict));
	Checks.Add(MakeShared<FJsonValueObject>(Engine));

	OutGate = MakeShared<FJsonObject>();
	OutGate->SetBoolField(TEXT("passed"), bStrictPass && bEnginePass);
	OutGate->SetArrayField(TEXT("checks"), Checks);
	OutGate->SetNumberField(TEXT("mesh_bone_count"), MeshBones);
	OutGate->SetNumberField(TEXT("skeleton_bone_count"), SkelBones);
	return bStrictPass && bEnginePass;
}

TSharedPtr<FJsonObject> FMCPSkeletalMeshCommands::HandleSetSkeletalMeshSkeleton(const TSharedPtr<FJsonObject>& Params)
{
	FString MeshPath, SkeletonPath, Error, Hint;
	EMCPErrorCode Code = EMCPErrorCode::InvalidArgument;
	USkeletalMesh* Mesh = SetSkeletonLoadTyped<USkeletalMesh>(Params, TEXT("mesh_path"), TEXT("SkeletalMesh"), MeshPath, Error, Code, Hint);
	if (!Mesh)
	{
		return FMCPCommonUtils::CreateErrorResponse(Error, Code, Hint);
	}
	USkeleton* Skeleton = SetSkeletonLoadTyped<USkeleton>(Params, TEXT("skeleton_path"), TEXT("Skeleton"), SkeletonPath, Error, Code, Hint);
	if (!Skeleton)
	{
		return FMCPCommonUtils::CreateErrorResponse(Error, Code, Hint);
	}

	UPackage* MeshPackage = Mesh->GetPackage();
	UPackage* SkeletonPackage = Skeleton->GetPackage();
	// Same refusal as the editor's own action (SkeletalMeshUtilities.cpp:418).
	if (MeshPackage->bIsCookedForEditor)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("%s is a cooked package and cannot be edited"), *MeshPath),
			EMCPErrorCode::AssetLocked,
			TEXT("Cooked-for-editor assets are read-only; assign the skeleton on the uncooked source asset."));
	}

	bool bSave = false;
	Params->TryGetBoolField(TEXT("save"), bSave);

	USkeleton* Previous = Mesh->GetSkeleton();
	const bool bSkeletonDirtyBefore = SkeletonPackage->IsDirty();
	const bool bAlreadySet = (Previous == Skeleton);

	TSharedPtr<FJsonObject> Gate;
	const bool bGatePassed = SetSkeletonRunGate(Mesh, Skeleton, Gate);

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetStringField(TEXT("mesh_path"), MeshPath);
	Result->SetStringField(TEXT("skeleton_path"), Skeleton->GetPathName());
	SetSkeletonSetPathOrNull(Result, TEXT("previous_skeleton"), Previous);
	Result->SetBoolField(TEXT("already_set"), bAlreadySet);
	Result->SetObjectField(TEXT("gate"), Gate);
	Result->SetBoolField(TEXT("skeleton_package_dirty_before"), bSkeletonDirtyBefore);

	const bool bDryRun = FMCPCommonUtils::ParseDryRun(Params);
	if (bDryRun)
	{
		Result->SetBoolField(TEXT("dry_run"), true);
		Result->SetBoolField(TEXT("would_set"), bGatePassed && !bAlreadySet);
		Result->SetBoolField(TEXT("changed"), false);
		Result->SetBoolField(TEXT("saved"), false);
		if (!bGatePassed)
		{
			Result->SetStringField(TEXT("reason"), TEXT("compatibility gate failed — see gate.checks"));
		}
		return FMCPCommonUtils::CreateSuccessResponse(Result);
	}

	Result->SetBoolField(TEXT("dry_run"), false);
	if (!bGatePassed || bAlreadySet)
	{
		// Nothing applied: a failed gate never mutates, and re-setting the same skeleton is a no-op.
		Result->SetBoolField(TEXT("changed"), false);
		Result->SetBoolField(TEXT("saved"), false);
		Result->SetStringField(TEXT("reason"), !bGatePassed
			? TEXT("compatibility gate failed — see gate.checks; nothing was changed and the Skeleton was not modified")
			: TEXT("the mesh already uses this skeleton; nothing was changed"));
		SetSkeletonSetPathOrNull(Result, TEXT("skeleton_after"), Mesh->GetSkeleton());
		Result->SetBoolField(TEXT("skeleton_package_dirty"), SkeletonPackage->IsDirty());
		Result->SetBoolField(TEXT("mesh_package_dirty"), MeshPackage->IsDirty());
		return FMCPCommonUtils::CreateSuccessResponse(Result);
	}

	// Mutation contract (USAGE §3.1). The Skeleton UPROPERTY is deprecated for direct
	// access; GetSkeletonMemberName() (SkeletalMesh.h:732) names it without the warning.
	FProperty* SkeletonProperty = FindFProperty<FProperty>(USkeletalMesh::StaticClass(), USkeletalMesh::GetSkeletonMemberName());
	Mesh->Modify();
	Mesh->PreEditChange(SkeletonProperty); // USkeletalMesh::PreEditChange finishes a pending async build first.
	Mesh->SetSkeleton(Skeleton);
	FPropertyChangedEvent ChangedEvent(SkeletonProperty, EPropertyChangeType::ValueSet);
	Mesh->PostEditChangeProperty(ChangedEvent); // runs USkeletalMesh::Build() (SkeletalMesh.cpp:1421-1426)
	Mesh->MarkPackageDirty();
	// The rebuild may run asynchronously; finish it so the read-back and the save see the final state.
	UObject* const MeshObject = Mesh;
	FAssetCompilingManager::Get().FinishCompilationForObjects(MakeArrayView(&MeshObject, 1));

	USkeleton* After = Mesh->GetSkeleton();
	SetSkeletonSetPathOrNull(Result, TEXT("skeleton_after"), After);
	if (After != Skeleton)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("SetSkeleton did not hold on %s: read back %s"), *MeshPath,
				After ? *After->GetPathName() : TEXT("None")),
			EMCPErrorCode::Internal,
			TEXT("Nothing was saved. Inspect the mesh with anim_skeletal_mesh_inspect and the editor log."));
	}

	bool bSaved = false;
	if (bSave)
	{
		// SaveLoadedAsset saves the package of the object passed — the mesh only.
		bSaved = UEditorAssetLibrary::SaveLoadedAsset(Mesh, /*bOnlyIfIsDirty=*/false);
	}

	Result->SetBoolField(TEXT("changed"), true);
	Result->SetBoolField(TEXT("saved"), bSaved);
	Result->SetBoolField(TEXT("skeleton_package_dirty"), SkeletonPackage->IsDirty());
	Result->SetBoolField(TEXT("mesh_package_dirty"), MeshPackage->IsDirty());
	if (bSave && !bSaved)
	{
		Result->SetStringField(TEXT("save_error"), TEXT("SaveLoadedAsset returned false — the skeleton is set in memory only; check the package is writable (not read-only / checked out elsewhere) and retry with asset_save."));
	}
	return FMCPCommonUtils::CreateSuccessResponse(Result);
}
