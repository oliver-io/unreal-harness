// See AssetManager.cpp for the rest of the FAssetManager implementation.
// This file holds the asset_fixup_redirectors handler (FAssetManager::FixupRedirectors).
// Its satellite AssetManager_RedirectorPlan.cpp holds the registry-only plan both the dry
// run and the real run read, the dry run itself, and the verified in-package removal —
// see AssetManager_Redirectors_Internal.h. Split out so AssetManager.cpp stays nearer the
// 600 LOC ceiling (USAGE §3.4).

#include "Commands/AssetManager.h"
#include "AssetManager_Redirectors_Internal.h"
#include "Commands/MCPCommonUtils.h"
#include "AssetRegistry/AssetRegistryModule.h"
#include "AssetRegistry/IAssetRegistry.h"
#include "AssetToolsModule.h"
#include "IAssetTools.h"
#include "Engine/Blueprint.h"
#include "FileHelpers.h"
#include "Misc/PackageName.h"
#include "ObjectTools.h"
#include "PackageTools.h"
#include "UObject/ObjectRedirector.h"
#include "UObject/StrongObjectPtr.h"
#include "UObject/UObjectHash.h"

TSharedPtr<FJsonObject> FAssetManager::FixupRedirectors(const TSharedPtr<FJsonObject>& Params)
{
	FString DirectoryPath;
	if (!Params->TryGetStringField(TEXT("directory_path"), DirectoryPath))
	{
		DirectoryPath = TEXT("/Game/");
	}

	FAssetRegistryModule& AssetRegistryModule =
		FModuleManager::LoadModuleChecked<FAssetRegistryModule>(TEXT("AssetRegistry"));
	IAssetRegistry& AssetRegistry = AssetRegistryModule.Get();

	if (DirectoryPath.Len() >= NAME_SIZE)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("directory_path too long (%d chars; max %d)"), DirectoryPath.Len(), NAME_SIZE - 1),
			EMCPErrorCode::InvalidPath,
			TEXT("`directory_path` exceeds the engine's FName length limit. Converting a string this long to an FName for the Asset Registry filter trips the engine's FName length assertion (checkf in FindOrStoreString) and fatally crashes the editor. Pass a normal `/Game/...` path."));
	}

	// The plan: redirectors under the folder, which of them sit inside a real asset's
	// package, and who references them. Registry only — nothing is loaded. The dry run
	// and the real run below both read it.
	MCPRedirectorFixup::FPlan Plan;
	MCPRedirectorFixup::BuildPlan(AssetRegistry, DirectoryPath, Plan);
	const TArray<FAssetData>& RedirectorAssets = Plan.RedirectorAssets;

	if (RedirectorAssets.Num() == 0)
	{
		// Empty case is the same shape on both paths — fixup is a no-op when
		// no redirectors exist. Surface the dry_run flag in the success
		// response so callers can branch consistently.
		TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
		Data->SetNumberField(TEXT("redirectors_found"), 0);
		Data->SetStringField(TEXT("message"), TEXT("No redirectors found under the given path"));
		if (FMCPCommonUtils::ParseDryRun(Params))
		{
			Data->SetBoolField(TEXT("dry_run"), true);
		}
		return CreateSuccessResponse(Data);
	}

	bool bFixInPackage = true;
	Params->TryGetBoolField(TEXT("fix_in_package"), bFixInPackage);

	if (FMCPCommonUtils::ParseDryRun(Params))
	{
		return MCPRedirectorFixup::MakeDryRunResponse(Plan, bFixInPackage);
	}

	// Load the redirector objects
	TArray<UObjectRedirector*> Redirectors;
	for (const FAssetData& AssetData : RedirectorAssets)
	{
		UObject* Obj = AssetData.GetAsset();
		UObjectRedirector* Redirector = Cast<UObjectRedirector>(Obj);
		if (Redirector)
		{
			Redirectors.Add(Redirector);
		}
	}

	// Headless port of FAssetFixUpRedirectors::ExecuteFixUp
	// (Engine/Source/Developer/AssetTools/Private/AssetFixUpRedirectors.cpp:562).
	//
	// We can't call IAssetTools::FixupReferencers — its tail end is
	// `SFixupRedirectorsReport::ShowModalDialog(...)` at line 939, which under
	// unattended mode returns an unset TOptional and the next `GetValue()` asserts,
	// crashing the editor. The modal only confirms the delete step; the actual
	// reference-rewriting work has already happened by that point. Skip the modal
	// and execute the same pipeline through public APIs.
	//
	// Pipeline (matches the engine version step-for-step):
	//   1. Gather referencers for each redirector via AssetRegistry (the shared plan)
	//   2. Load each referencing package (recording temp-loads for cleanup)
	//   3. Root referencing-package objects so the rewrite doesn't GC them mid-flight
	//   4. Build old→new FSoftObjectPath map (+ Blueprint Class / DefaultObject variants)
	//   5. IAssetTools::RenameReferencingSoftObjectPaths — the actual fixup
	//   6. PromptForCheckoutAndSave the rewritten packages (no prompt)
	//   7. Delete redirectors whose referencers all saved cleanly
	//      (leave a redirector intact if any of its referencers failed to save —
	//      removing it would orphan those references)
	//   8. UnloadPackages for anything we temp-loaded
	//
	// Intentionally skipped relative to the engine version:
	//   - SCC checkout step (PromptForCheckoutAndSave handles it internally in
	//     unattended mode)
	//   - CollectionManager::HandleRedirectorDeleted (niche — leaves stale collection
	//     entries but does not corrupt asset references; would need CollectionManager
	//     in Build.cs as a new module dep)
	//   - LevelInstance loader reset (niche)
	//   - Asset Registry path rescan (perf-only, no correctness impact)
	//   - SFixupRedirectorsReport modal (the crash site)

	IAssetTools& AssetTools = FModuleManager::LoadModuleChecked<FAssetToolsModule>(TEXT("AssetTools")).Get();

	// 1. Referencers per redirector — read from the plan (the dry run's source too).
	struct FRedirectorEntry
	{
		UObjectRedirector* Redirector;
		FName              PackageName;
		TArray<FName>      ReferencingPackageNames;
	};
	TArray<FRedirectorEntry> Entries;
	Entries.Reserve(Redirectors.Num());
	for (UObjectRedirector* R : Redirectors)
	{
		FRedirectorEntry E;
		E.Redirector  = R;
		E.PackageName = R->GetOutermost()->GetFName();
		if (const TArray<FName>* Refs = Plan.ReferencersByPackage.Find(E.PackageName))
		{
			E.ReferencingPackageNames = *Refs;
		}
		Entries.Add(MoveTemp(E));
	}

	// 2. Load the content referencers the plan lists. C++ (/Script) referencers are
	// `LoadObject<>` / `FSoftObjectPath` literals and can't be rewritten here (the
	// move_asset text-ref entry covers that workflow). A referencer that exists on disk
	// but fails to load is not rewritten either, so it keeps its redirector too.
	TSet<UPackage*> PackagesToSave;
	TSet<UPackage*> TempLoadedPackages;
	TSet<FName>     CompiledInReferencers = Plan.ScriptReferencers;  // tracked for the response payload
	TArray<FName>   ReferencersFailedToLoad;
	for (const FName RefName : Plan.ContentReferencers)
	{
		FNameBuilder PackageName(RefName);
		UPackage* Pkg = FindPackage(nullptr, *PackageName);
		if (!Pkg)
		{
			Pkg = LoadPackage(nullptr, *PackageName, LOAD_None);
			if (Pkg)
			{
				TempLoadedPackages.Add(Pkg);
			}
		}
		if (!Pkg)
		{
			if (FPackageName::DoesPackageExist(RefName.ToString()))
			{
				ReferencersFailedToLoad.Add(RefName);
			}
			continue;
		}
		if (Pkg->HasAnyPackageFlags(PKG_CompiledIn))
		{
			CompiledInReferencers.Add(RefName);
		}
		else
		{
			PackagesToSave.Add(Pkg);
		}
	}

	// 3. Root referencing-package objects so they survive GC during the rewrite.
	// Matches FAssetFixUpRedirectors lines 732-741.
	TArray<TStrongObjectPtr<UObject>> RootedObjects;
	for (UPackage* Pkg : PackagesToSave)
	{
		ForEachObjectWithPackage(Pkg, [&RootedObjects](UObject* Object)
		{
			RootedObjects.Emplace(Object);
			return true;
		}, /*bIncludeNestedObjects=*/ false, /*ExclusionFlags=*/ RF_Standalone, EInternalObjectFlags::RootSet);
	}

	// 4. Build old→new redirect map. For Blueprint redirector targets, add
	// Class (`_C`) and CDO (`Default__X_C`) variants so generated-class refs
	// are also rewritten (engine path lines 846-861).
	TMap<FSoftObjectPath, FSoftObjectPath> RedirectorMap;
	for (UObjectRedirector* R : Redirectors)
	{
		if (!R || !R->DestinationObject)
		{
			continue;
		}
		FSoftObjectPath OldPath(R);
		FSoftObjectPath NewPath(R->DestinationObject);
		RedirectorMap.Add(OldPath, NewPath);
		if (Cast<UBlueprint>(R->DestinationObject))
		{
			RedirectorMap.Add(
				FSoftObjectPath(FString::Printf(TEXT("%s_C"), *OldPath.ToString())),
				FSoftObjectPath(FString::Printf(TEXT("%s_C"), *NewPath.ToString())));
			RedirectorMap.Add(
				FSoftObjectPath(FString::Printf(TEXT("%s.Default__%s_C"),
					*OldPath.GetLongPackageName(), *OldPath.GetAssetName())),
				FSoftObjectPath(FString::Printf(TEXT("%s.Default__%s_C"),
					*NewPath.GetLongPackageName(), *NewPath.GetAssetName())));
		}
	}

	// 5. Rewrite soft-object references across all loaded referencing packages.
	// This is the actual "fixup" work; everything before this gathers state and
	// everything after persists / cleans up.
	AssetTools.RenameReferencingSoftObjectPaths(PackagesToSave.Array(), RedirectorMap);

	// 6. Save rewritten packages. PromptForCheckoutAndSave checks out via SCC
	// and writes to disk; with bPromptToSave=false and the bridge-wide unattended
	// guard, any internal modals auto-default and the call returns synchronously.
	TArray<UPackage*> FailedToSave;
	if (PackagesToSave.Num() > 0)
	{
		FEditorFileUtils::PromptForCheckoutAndSave(
			PackagesToSave.Array(),
			/*bCheckDirty=*/   false,
			/*bPromptToSave=*/ false,
			&FailedToSave);
	}

	// 7. Delete redirectors whose referencers all saved cleanly. If any
	// referencer failed to save (or to load), the redirector stays in place as a
	// bridge (deleting it would orphan the now-stale on-disk reference).
	// Also skip if any code referencer hit it — code can't be auto-rewritten.
	TSet<FName> FailedReferencers;
	TArray<FName> PackagesSaved;   // compare with the dry run's diff.would_resave
	TArray<FName> PackagesFailed;
	for (UPackage* P : FailedToSave)
	{
		FailedReferencers.Add(P->GetFName());
		PackagesFailed.Add(P->GetFName());
	}
	for (UPackage* P : PackagesToSave)
	{
		if (!FailedReferencers.Contains(P->GetFName()))
		{
			PackagesSaved.Add(P->GetFName());
		}
	}
	for (const FName Ref : ReferencersFailedToLoad)
	{
		FailedReferencers.Add(Ref);
	}

	TArray<UObject*> ObjectsToDelete;
	// What the delete below is expected to remove, tracked per KIND. The engine's
	// DeleteObjects returns the number of OBJECTS it deleted, and a standalone
	// redirector is deleted as two objects (the redirector and its package) — which
	// is why `redirectors_deleted` used to read 2 per redirector.
	TArray<TWeakObjectPtr<UObjectRedirector>> QueuedRedirectors;
	TArray<FString> QueuedPackageNames;
	TSet<UPackage*> QueuedPackages;
	// Redirectors living inside a real asset's package: handled after the delete.
	struct FInPackageRedirector
	{
		TWeakObjectPtr<UObjectRedirector> Redirector;
		FString Path;
		FString OwningPackage;
		FString Destination;
		bool bReferencersSaved = true;
	};
	TArray<FInPackageRedirector> InPackageRedirectors;

	int32 RedirectorsKept = 0;
	for (const FRedirectorEntry& E : Entries)
	{
		const bool bAllReferencersSaved =
			!MCPRedirectorFixup::AnyReferencerIn(E.ReferencingPackageNames, FailedReferencers) &&
			!MCPRedirectorFixup::AnyReferencerIn(E.ReferencingPackageNames, CompiledInReferencers);

		UPackage* RedirectorPackage = E.Redirector->GetOutermost();

		if (Plan.PackagesWithOtherAssets.Contains(E.PackageName))
		{
			FInPackageRedirector Info;
			Info.Redirector = E.Redirector;
			Info.Path = E.Redirector->GetPathName();
			Info.OwningPackage = RedirectorPackage->GetName();
			Info.Destination = E.Redirector->DestinationObject
				? E.Redirector->DestinationObject->GetPathName() : FString();
			Info.bReferencersSaved = bAllReferencersSaved;
			InPackageRedirectors.Add(MoveTemp(Info));
			continue;
		}

		if (!bAllReferencersSaved)
		{
			++RedirectorsKept;
			continue;
		}
		if (QueuedPackages.Contains(RedirectorPackage))
		{
			continue; // every redirector in this package was queued with the first one
		}
		QueuedPackages.Add(RedirectorPackage);

		bool bContainsAtLeastOneOtherAsset = false;
		ForEachObjectWithOuter(RedirectorPackage, [&ObjectsToDelete, &QueuedRedirectors, &bContainsAtLeastOneOtherAsset](UObject* Obj)
		{
			if (UObjectRedirector* RR = Cast<UObjectRedirector>(Obj))
			{
				RR->RemoveFromRoot();
				ObjectsToDelete.Add(RR);
				QueuedRedirectors.Add(RR);
			}
			else
			{
				bContainsAtLeastOneOtherAsset = true;
			}
		});
		if (!bContainsAtLeastOneOtherAsset)
		{
			RedirectorPackage->RemoveFromRoot();
			ObjectsToDelete.Add(RedirectorPackage);
			QueuedPackageNames.Add(RedirectorPackage->GetName());
		}
	}

	// Release strong-pointer roots before delete so referencers can GC normally.
	RootedObjects.Empty();

	const int32 ObjectsDeleted = (ObjectsToDelete.Num() > 0)
		? ObjectTools::DeleteObjects(ObjectsToDelete, /*bShowConfirmation=*/ false)
		: 0;

	// Count what is actually gone. A deleted object has either been collected or had
	// its RF_Public flag cleared (ObjectTools::DeleteSingleObject); a deleted package
	// no longer has a file.
	int32 RedirectorsDeleted = 0;
	for (const TWeakObjectPtr<UObjectRedirector>& Weak : QueuedRedirectors)
	{
		const UObjectRedirector* R = Weak.Get();
		if (!R || !R->HasAnyFlags(RF_Public))
		{
			++RedirectorsDeleted;
		}
	}
	int32 RedirectorPackagesDeleted = 0;
	for (const FString& PackageName : QueuedPackageNames)
	{
		if (!FPackageName::DoesPackageExist(PackageName))
		{
			++RedirectorPackagesDeleted;
		}
	}
	RedirectorsKept += QueuedRedirectors.Num() - RedirectorsDeleted;

	// In-package redirectors: detach, resave the owning package, then VERIFY in memory and
	// on disk (RemoveInPackageRedirector — GAP-134 explains why the save alone is no proof).
	TArray<TSharedPtr<FJsonValue>> InPackageArr;
	int32 InPackageRemoved = 0;
	for (const FInPackageRedirector& Info : InPackageRedirectors)
	{
		TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
		Entry->SetStringField(TEXT("kind"), TEXT("in_package_redirector"));
		Entry->SetStringField(TEXT("path"), Info.Path);
		Entry->SetStringField(TEXT("owning_package"), Info.OwningPackage);
		Entry->SetStringField(TEXT("destination"), Info.Destination);

		bool bRemoved = false;
		FString Reason = MCPRedirectorFixup::InPackageSkipReason(bFixInPackage, Info.bReferencersSaved);
		if (Reason.IsEmpty())
		{
			TSharedPtr<FJsonObject> Verification;
			bRemoved = MCPRedirectorFixup::RemoveInPackageRedirector(AssetRegistry, Info.Redirector.Get(),
				PackagesSaved, PackagesFailed, Reason, Verification);
			if (Verification.IsValid())
			{
				Entry->SetObjectField(TEXT("verification"), Verification);
			}
			if (bRemoved)
			{
				++InPackageRemoved;
			}
		}
		Entry->SetBoolField(TEXT("removed"), bRemoved);
		if (!Reason.IsEmpty())
		{
			Entry->SetStringField(TEXT("reason"), Reason);
		}
		InPackageArr.Add(MakeShared<FJsonValueObject>(Entry));
	}

	// 8. Unload anything we temp-loaded for the rewrite. Errors here are
	// non-fatal — the rewrite + save already committed.
	if (TempLoadedPackages.Num() > 0)
	{
		FText UnloadError;
		UPackageTools::UnloadPackages(TempLoadedPackages.Array(), UnloadError, /*bUnloadDirtyPackages=*/ true);
	}

	TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
	Data->SetNumberField(TEXT("redirectors_found"),         RedirectorAssets.Num());
	Data->SetNumberField(TEXT("redirectors_processed"),     Redirectors.Num());
	// One per redirector object actually removed (standalone + verified in-package).
	Data->SetNumberField(TEXT("redirectors_deleted"),       RedirectorsDeleted + InPackageRemoved);
	Data->SetNumberField(TEXT("redirector_packages_deleted"), RedirectorPackagesDeleted);
	// The engine's raw count (redirector objects + their packages) — kept for
	// transparency; it is what `redirectors_deleted` used to report.
	Data->SetNumberField(TEXT("objects_deleted"),           ObjectsDeleted);
	Data->SetNumberField(TEXT("redirectors_kept"),          RedirectorsKept);
	Data->SetNumberField(TEXT("in_package_redirector_count"), InPackageRedirectors.Num());
	Data->SetNumberField(TEXT("in_package_redirectors_removed"), InPackageRemoved);
	Data->SetArrayField(TEXT("in_package_redirectors"),     InPackageArr);
	Data->SetNumberField(TEXT("packages_rewritten"),        PackagesToSave.Num());
	Data->SetNumberField(TEXT("packages_failed_to_save"),   FailedToSave.Num());
	Data->SetNumberField(TEXT("compiled_in_referencers"),   CompiledInReferencers.Num());
	// Every package this run saved / failed to save (rewritten referencers + resaved
	// owning packages) — the dry run's diff.would_resave lists the same names.
	Data->SetArrayField(TEXT("packages_saved"),             MCPRedirectorFixup::NamesToJson(PackagesSaved));
	Data->SetArrayField(TEXT("packages_failed"),            MCPRedirectorFixup::NamesToJson(PackagesFailed));
	Data->SetArrayField(TEXT("referencers_failed_to_load"), MCPRedirectorFixup::NamesToJson(ReferencersFailedToLoad));
	Data->SetArrayField(TEXT("compiled_in_referencer_packages"), MCPRedirectorFixup::NamesToJson(CompiledInReferencers.Array()));
	Data->SetStringField(TEXT("directory"),                 DirectoryPath);

	return CreateSuccessResponse(Data);
}
