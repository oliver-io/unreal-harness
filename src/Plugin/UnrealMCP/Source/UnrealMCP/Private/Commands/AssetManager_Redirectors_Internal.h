#pragma once

// Internal to the asset_fixup_redirectors implementation — shared by
//   AssetManager_Redirectors.cpp      (FAssetManager::FixupRedirectors: the real run's pipeline)
//   AssetManager_RedirectorPlan.cpp   (the registry-only plan, the dry run built from it,
//                                      and the verified removal of an in-package redirector)
// The dry run and the real run both read the SAME plan, so the dry run's `would_resave`
// is the real run's save list by construction (GAP-134).

#include "CoreMinimal.h"
#include "AssetRegistry/AssetData.h"
#include "Dom/JsonObject.h"
#include "Dom/JsonValue.h"

class IAssetRegistry;
class UObjectRedirector;

namespace MCPRedirectorFixup
{
	/** What a fixup over one folder will touch. Built from the asset registry only (nothing is loaded). */
	struct FPlan
	{
		/** Every redirector under the folder. */
		TArray<FAssetData> RedirectorAssets;
		/** Redirector packages that also hold a real (non-redirector) asset. */
		TSet<FName> PackagesWithOtherAssets;
		/** Redirector package -> the packages that reference it (registry, package dependencies). */
		TMap<FName, TArray<FName>> ReferencersByPackage;
		/** Content referencers, unique, in discovery order: the packages the rewrite loads and saves. */
		TArray<FName> ContentReferencers;
		/** C++ (/Script/...) referencers: cannot be rewritten; their redirector stays in place. */
		TSet<FName> ScriptReferencers;
	};

	/** Fill Plan for every redirector under DirectoryPath (recursive). */
	void BuildPlan(IAssetRegistry& AssetRegistry, const FString& DirectoryPath, FPlan& Plan);

	/** True when any of Referencers is in Set. */
	bool AnyReferencerIn(const TArray<FName>& Referencers, const TSet<FName>& Set);

	/** Why an in-package redirector will NOT be removed, or empty when removal will be tried. */
	FString InPackageSkipReason(bool bFixInPackage, bool bReferencersOk);

	/** Package names as a JSON string array. */
	TArray<TSharedPtr<FJsonValue>> NamesToJson(const TArray<FName>& Names);

	/** The dry-run response for Plan: deleted[], in_package_redirectors[], would_resave[]. */
	TSharedPtr<FJsonObject> MakeDryRunResponse(const FPlan& Plan, bool bFixInPackage);

	/**
	 * Remove one in-package redirector and VERIFY it: invalidate its loader export, detach it
	 * (ObjectTools::DeleteRedirector), save the owning package, then check the package in
	 * memory and the file on disk (forced asset-registry rescan). True only when the save
	 * succeeded, no public redirector of that name is left in memory and the rescanned file
	 * no longer lists it. OutReason says why otherwise; OutVerification carries
	 * {saved, in_memory_after_save, on_disk_after_save}. The owning package is appended to
	 * InOutPackagesSaved or InOutPackagesFailed.
	 */
	bool RemoveInPackageRedirector(IAssetRegistry& AssetRegistry, UObjectRedirector* Redirector,
		TArray<FName>& InOutPackagesSaved, TArray<FName>& InOutPackagesFailed,
		FString& OutReason, TSharedPtr<FJsonObject>& OutVerification);
}
