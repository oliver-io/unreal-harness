// Satellite of AssetManager_Redirectors.cpp (asset_fixup_redirectors) — see
// AssetManager_Redirectors_Internal.h for the split. This file holds the registry-only
// plan, the dry run built from it, and the verified removal of an in-package redirector.

#include "AssetManager_Redirectors_Internal.h"
#include "Commands/MCPCommonUtils.h"
#include "AssetRegistry/IAssetRegistry.h"
#include "FileHelpers.h"
#include "Misc/PackageName.h"
#include "Misc/Paths.h"
#include "ObjectTools.h"
#include "UObject/LinkerLoad.h"
#include "UObject/ObjectRedirector.h"
#include "UObject/Package.h"

namespace MCPRedirectorFixup
{
	void BuildPlan(IAssetRegistry& AssetRegistry, const FString& DirectoryPath, FPlan& Plan)
	{
		FARFilter Filter;
		Filter.PackagePaths.Add(*DirectoryPath);
		Filter.bRecursivePaths = true;
		Filter.ClassPaths.Add(UObjectRedirector::StaticClass()->GetClassPathName());
		AssetRegistry.GetAssets(Filter, Plan.RedirectorAssets);

		TSet<FName> SeenReferencers;
		for (const FAssetData& AssetData : Plan.RedirectorAssets)
		{
			const FName PackageName = AssetData.PackageName;
			if (Plan.ReferencersByPackage.Contains(PackageName))
			{
				continue;
			}

			// A redirector normally sits alone in its own package (the stub left where a
			// moved asset used to be). One can also live INSIDE a real asset's package —
			// e.g. `/Game/Foo/SK_Foo.SK_Foo1` next to the mesh `SK_Foo.SK_Foo`. That one
			// cannot be removed by deleting a file: the package belongs to a live asset.
			TArray<FAssetData> InPackage;
			AssetRegistry.GetAssetsByPackageName(PackageName, InPackage, /*bIncludeOnlyOnDiskAssets=*/ false);
			for (const FAssetData& Other : InPackage)
			{
				if (Other.AssetClassPath != UObjectRedirector::StaticClass()->GetClassPathName())
				{
					Plan.PackagesWithOtherAssets.Add(PackageName);
					break;
				}
			}

			TArray<FName> Referencers;
			AssetRegistry.GetReferencers(PackageName, Referencers);
			for (const FName Ref : Referencers)
			{
				if (SeenReferencers.Contains(Ref))
				{
					continue;
				}
				SeenReferencers.Add(Ref);
				if (FPackageName::IsScriptPackage(Ref.ToString()))
				{
					Plan.ScriptReferencers.Add(Ref);
				}
				else
				{
					Plan.ContentReferencers.Add(Ref);
				}
			}
			Plan.ReferencersByPackage.Add(PackageName, MoveTemp(Referencers));
		}
	}

	bool AnyReferencerIn(const TArray<FName>& Referencers, const TSet<FName>& Set)
	{
		for (const FName Ref : Referencers)
		{
			if (Set.Contains(Ref))
			{
				return true;
			}
		}
		return false;
	}

	FString InPackageSkipReason(bool bFixInPackage, bool bReferencersOk)
	{
		if (!bFixInPackage)
		{
			return TEXT("fix_in_package is false — reported only");
		}
		if (!bReferencersOk)
		{
			return TEXT("a package that references it could not be rewritten and saved (or is C++ code); removing it would orphan that reference");
		}
		return FString();
	}

	TArray<TSharedPtr<FJsonValue>> NamesToJson(const TArray<FName>& Names)
	{
		TArray<TSharedPtr<FJsonValue>> Out;
		Out.Reserve(Names.Num());
		for (const FName Name : Names)
		{
			Out.Add(MakeShared<FJsonValueString>(Name.ToString()));
		}
		return Out;
	}

	// dry_run: everything the real run decides from the plan, nothing applied.
	//   deleted[]                — standalone redirectors (their stub package is deleted)
	//   in_package_redirectors[] — redirectors inside a real asset's package (that package is resaved)
	//   would_resave[]           — EVERY package the real run saves: each content referencer it
	//                              rewrites, plus each owning package of an in-package redirector it
	//                              will remove. The real run reports the same names as
	//                              packages_saved (or packages_failed).
	TSharedPtr<FJsonObject> MakeDryRunResponse(const FPlan& Plan, bool bFixInPackage)
	{
		TArray<TSharedPtr<FJsonValue>> DeletedArr;
		TArray<TSharedPtr<FJsonValue>> InPackageArr;
		TArray<FName> WouldResave = Plan.ContentReferencers;
		DeletedArr.Reserve(Plan.RedirectorAssets.Num());
		for (const FAssetData& AssetData : Plan.RedirectorAssets)
		{
			const TArray<FName>& Referencers = Plan.ReferencersByPackage.FindChecked(AssetData.PackageName);
			const bool bCodeReferenced = AnyReferencerIn(Referencers, Plan.ScriptReferencers);

			TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
			Entry->SetStringField(TEXT("path"), AssetData.GetObjectPathString());
			Entry->SetArrayField(TEXT("referencers"), NamesToJson(Referencers));
			if (Plan.PackagesWithOtherAssets.Contains(AssetData.PackageName))
			{
				const FString SkipReason = InPackageSkipReason(bFixInPackage, !bCodeReferenced);
				Entry->SetStringField(TEXT("kind"), TEXT("in_package_redirector"));
				Entry->SetStringField(TEXT("owning_package"), AssetData.PackageName.ToString());
				Entry->SetBoolField(TEXT("would_resave"), SkipReason.IsEmpty());
				if (SkipReason.IsEmpty())
				{
					WouldResave.AddUnique(AssetData.PackageName);
				}
				else
				{
					Entry->SetStringField(TEXT("reason"), SkipReason);
				}
				InPackageArr.Add(MakeShared<FJsonValueObject>(Entry));
			}
			else
			{
				Entry->SetBoolField(TEXT("would_delete"), !bCodeReferenced);
				if (bCodeReferenced)
				{
					Entry->SetStringField(TEXT("reason"), TEXT("referenced from C++ (a /Script package) — cannot be rewritten; the redirector is kept"));
				}
				DeletedArr.Add(MakeShared<FJsonValueObject>(Entry));
			}
		}

		TSharedPtr<FJsonObject> Diff = MakeShared<FJsonObject>();
		Diff->SetArrayField(TEXT("deleted"), DeletedArr);
		Diff->SetArrayField(TEXT("in_package_redirectors"), InPackageArr);
		Diff->SetArrayField(TEXT("would_resave"), NamesToJson(WouldResave));
		Diff->SetArrayField(TEXT("compiled_in_referencers"), NamesToJson(Plan.ScriptReferencers.Array()));
		TSharedPtr<FJsonObject> Wrapped = FMCPCommonUtils::CreateDryRunResponse(Diff);
		Wrapped->SetNumberField(TEXT("redirectors_found"), Plan.RedirectorAssets.Num());
		Wrapped->SetNumberField(TEXT("in_package_redirector_count"), InPackageArr.Num());
		Wrapped->SetNumberField(TEXT("would_resave_count"), WouldResave.Num());
		return Wrapped;
	}

	// Re-read the package FILE through a forced asset-registry rescan and say whether it
	// still holds an asset named RedirectorName that is a redirector: "present" / "absent",
	// or "unknown" when the file could not be found or the rescan returned nothing for it.
	static FString RedirectorOnDisk(IAssetRegistry& AssetRegistry, const FString& PackageName, FName RedirectorName)
	{
		FString Filename;
		if (!FPackageName::DoesPackageExist(PackageName, &Filename))
		{
			return TEXT("unknown");
		}
		TArray<FString> Files;
		Files.Add(FPaths::ConvertRelativePathToFull(Filename));
		AssetRegistry.ScanFilesSynchronous(Files, /*bForceRescan=*/ true);

		TArray<FAssetData> OnDisk;
		AssetRegistry.GetAssetsByPackageName(FName(*PackageName), OnDisk, /*bIncludeOnlyOnDiskAssets=*/ true);
		if (OnDisk.Num() == 0)
		{
			// The package holds at least its real asset; an empty answer means the scan did
			// not report on this file, not that the redirector is gone.
			return TEXT("unknown");
		}
		for (const FAssetData& Asset : OnDisk)
		{
			if (Asset.AssetName == RedirectorName && Asset.IsRedirector())
			{
				return TEXT("present");
			}
		}
		return TEXT("absent");
	}

	// The engine's own way to drop a redirector object without deleting its package is
	// ObjectTools::DeleteRedirector (ObjectTools.cpp:4013): notify the asset registry, strip
	// RF_Public, move the object to the transient package and clear its destination. The
	// owning package must then be RESAVED, or the redirector is back on the next load.
	//
	// GAP-134 — DeleteRedirector alone is not enough. Its Rename detaches the object from the
	// package's loader (UObject::Rename -> SetLinker(nullptr), Obj.cpp:309; the export entry
	// is emptied by FObjectExport::ResetObject, UObjectLinker.cpp:129-137) but leaves that
	// export loadable. Saving the package runs ConditionalFlushAsyncLoadingForSave
	// (SavePackage2.cpp:3995 -> Linker.cpp:820-838), which — whenever any async load is in
	// flight — issues a LoadPackageAsync for this very package; the loader recreates every
	// empty export from the file (FLinkerLoad::CreateExport, LinkerLoad.cpp:5229, reached from
	// AsyncLoading2.cpp:7412), so a fresh public redirector is back in the package and the
	// save writes it again. Observed 2026-12-04 on SK_FPGun: the save logged
	// "[2] browsable assets" (UnrealEdSrv.cpp:435 counts IsAsset() objects; the detached
	// redirector is not one) and wrote a byte-identical file, while the old code reported
	// removed:true from the save's return code alone.
	// FLinkerLoad::InvalidateExport (LinkerLoad.cpp:774) marks the export failed
	// (bExportLoadFailed); SetLinker keeps that mark (UObjectLinker.cpp:135-137) and
	// CreateExport honours it (LinkerLoad.cpp:5451), so nothing recreates the object. And the
	// result is only `true` after checking the package in memory AND the file on disk.
	bool RemoveInPackageRedirector(IAssetRegistry& AssetRegistry, UObjectRedirector* Redirector,
		TArray<FName>& InOutPackagesSaved, TArray<FName>& InOutPackagesFailed,
		FString& OutReason, TSharedPtr<FJsonObject>& OutVerification)
	{
		UPackage* Owning = Redirector ? Redirector->GetOutermost() : nullptr;
		if (!Redirector || !Owning)
		{
			OutReason = TEXT("the redirector object is no longer loaded");
			return false;
		}
		const FName RedirectorName = Redirector->GetFName();
		const FString OwningName = Owning->GetName();

		FLinkerLoad::InvalidateExport(Redirector);
		Redirector->RemoveFromRoot();
		ObjectTools::DeleteRedirector(Redirector);
		Owning->MarkPackageDirty();

		TArray<UPackage*> OwningToSave{Owning};
		TArray<UPackage*> OwningFailed;
		const FEditorFileUtils::EPromptReturnCode Code = FEditorFileUtils::PromptForCheckoutAndSave(
			OwningToSave, /*bCheckDirty=*/ false, /*bPromptToSave=*/ false, &OwningFailed);
		const bool bSaved = (Code == FEditorFileUtils::PR_Success && OwningFailed.Num() == 0);
		if (bSaved)
		{
			InOutPackagesSaved.AddUnique(Owning->GetFName());
		}
		else
		{
			InOutPackagesFailed.AddUnique(Owning->GetFName());
		}

		// (a) the save writes what is in memory: no public redirector of that name may be
		// left in the package; (b) the file itself, re-read by a forced rescan.
		const UObjectRedirector* Back = FindObjectFast<UObjectRedirector>(Owning, RedirectorName);
		const bool bInMemory = Back && Back->HasAnyFlags(RF_Public);
		const FString OnDisk = bSaved ? RedirectorOnDisk(AssetRegistry, OwningName, RedirectorName) : FString(TEXT("unknown"));

		OutVerification = MakeShared<FJsonObject>();
		OutVerification->SetBoolField(TEXT("saved"), bSaved);
		OutVerification->SetBoolField(TEXT("in_memory_after_save"), bInMemory);
		OutVerification->SetStringField(TEXT("on_disk_after_save"), OnDisk);

		if (!bSaved)
		{
			OutReason = TEXT("the redirector was detached in memory but the owning package failed to save — it is still on disk; save that package (asset_save) to finish");
			return false;
		}
		if (bInMemory)
		{
			OutReason = TEXT("the owning package was saved, but a redirector with this name is back in it in memory (recreated by the engine's loader), so the saved file holds it again");
			return false;
		}
		if (OnDisk == TEXT("present"))
		{
			OutReason = TEXT("the owning package was saved, but a forced asset-registry rescan of the file still lists the redirector");
			return false;
		}
		if (OnDisk != TEXT("absent"))
		{
			OutReason = TEXT("the owning package was saved and the redirector is gone from memory, but the file could not be re-scanned to confirm it is gone on disk — check with asset_list {include_subobjects:true, class_filter:\"ObjectRedirector\"}");
			return false;
		}
		return true;
	}
}
