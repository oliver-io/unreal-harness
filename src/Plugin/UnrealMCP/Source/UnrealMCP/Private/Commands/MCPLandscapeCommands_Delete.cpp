// Satellite of MCPLandscapeCommands.cpp (dispatch lives there) — the
// `landscape_delete` handler: destroy one whole landscape (the ALandscape, its
// loaded streaming proxies and its landscape spline actors) without arming the
// delayed ULandscapeSubsystem::Tick crash.
//
// The crash (docs/BUGS.md "Bare ALandscape spawn+delete", UE 5.7):
// ALandscapeProxy::PostRegisterAllComponents registers every proxy with
// ULandscapeSubsystem unconditionally (Landscape.cpp:3083-3090), but
// ALandscapeProxy::UnregisterAllComponents skips the whole unregister when
// LandscapeGuid is invalid (Landscape.cpp:3111-3139, guard at :3117). A proxy
// with an invalid guid (a bare spawn — no Import ever ran) therefore leaves a
// stale ULandscapeSubsystem::LandscapeActors entry when destroyed; GC nulls it
// and ULandscapeSubsystem::Tick dereferences it (LandscapeSubsystem.cpp:791-794).
// The subsystem's Register/UnregisterActor are not exported (MinimalAPI class,
// LandscapeSubsystem.h:101-111), so no defuse is possible from here: such a
// proxy is REFUSED, never destroyed. A landscape made by Import
// (landscape_create_from_heightmap, the editor's New Landscape) has a valid guid
// (LandscapeEdit.cpp:3204), so its unregister is symmetric — and this handler
// verifies it after the destroy through the public
// ALandscapeProxy::bIsRegisteredWithSubsystem flag (LandscapeProxy.h:890).

#include "Commands/MCPLandscapeCommands.h"
#include "Commands/MCPCommonUtils.h"

#include "Editor.h"
#include "EngineUtils.h"
#include "Engine/World.h"
#include "Landscape.h"
#include "LandscapeProxy.h"
#include "LandscapeStreamingProxy.h"
#include "LandscapeInfo.h"
#include "LandscapeSplineActor.h"
#include "ILandscapeSplineInterface.h"
#if WITH_EDITOR
#include "ScopedTransaction.h"
#endif

#if WITH_EDITOR
static TSharedPtr<FJsonObject> LandscapeDeleteActorJson(const AActor* Actor, const TCHAR* Role)
{
	TSharedPtr<FJsonObject> O = MakeShared<FJsonObject>();
	O->SetStringField(TEXT("label"), Actor->GetActorLabel());
	O->SetStringField(TEXT("name"), Actor->GetName());
	O->SetStringField(TEXT("class"), Actor->GetClass()->GetName());
	O->SetStringField(TEXT("role"), Role);
	O->SetStringField(TEXT("level"), Actor->GetLevel() ? Actor->GetLevel()->GetOutermost()->GetName() : FString());
	return O;
}
#endif

TSharedPtr<FJsonObject> FMCPLandscapeCommands::HandleDelete(const TSharedPtr<FJsonObject>& Params)
{
#if !WITH_EDITOR
	return FMCPCommonUtils::CreateErrorResponse(
		TEXT("Landscape deletion requires the editor"), EMCPErrorCode::Internal,
		TEXT("landscape_delete destroys editor-world actors; it is unavailable in this build configuration."));
#else
	FString ActorName;
	if (!Params.IsValid() || !Params->TryGetStringField(TEXT("actor_name"), ActorName) || ActorName.IsEmpty())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("Missing required param: actor_name"), EMCPErrorCode::InvalidArgument,
			TEXT("`actor_name` is the label (or internal name) of the ALandscape to delete; landscape_inspect lists them."));
	}
	UWorld* World = GEditor ? GEditor->GetEditorWorldContext().World() : nullptr;
	if (!World)
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("No editor world"), EMCPErrorCode::Internal,
			TEXT("GEditor world is unavailable — retry once the editor has finished loading a map."));
	}
	if (GEditor->IsPlaySessionInProgress())
	{
		return FMCPCommonUtils::CreateErrorResponse(TEXT("A Play-In-Editor session is running"), EMCPErrorCode::PieActive,
			TEXT("Stop PIE (pie_stop) first."));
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
		return FMCPCommonUtils::CreateErrorResponse(FString::Printf(TEXT("Landscape actor not found: %s"), *ActorName),
			EMCPErrorCode::ActorNotFound, TEXT("`actor_name` matched no ALandscapeProxy (label or internal name). landscape_inspect lists them."));
	}

	// ── The crash guard: never destroy a proxy whose guid is invalid ───────
	if (!Named->GetLandscapeGuid().IsValid())
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("Refused: '%s' has no valid LandscapeGuid (a bare-spawned landscape, never imported). Destroying it would leave a stale ULandscapeSubsystem entry and crash the editor minutes later (docs/BUGS.md \"Bare ALandscape spawn+delete\")."), *ActorName),
			EMCPErrorCode::InvalidArgument,
			TEXT("Leave the actor where it is — it is harmless while it exists — and do not save the level with it. Whether closing the level unsaved or restarting the editor discards it safely is not verified; a disposable editor session is the safe place to experiment. Nothing was changed."));
	}

	ALandscape* Landscape = Cast<ALandscape>(Named);
	if (!Landscape)
	{
		ALandscape* Owner = Named->GetLandscapeActor();
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("'%s' is a %s, part of a larger landscape"), *ActorName, *Named->GetClass()->GetName()),
			EMCPErrorCode::InvalidArgument,
			FString::Printf(TEXT("landscape_delete removes whole landscapes: pass the ALandscape%s. Nothing was changed."),
				Owner ? *FString::Printf(TEXT(" ('%s')"), *Owner->GetActorLabel()) : TEXT(" (not loaded — load it first)")));
	}
	if (Landscape->IsInLevelInstance() && !Landscape->IsInEditLevelInstance())
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("'%s' belongs to a Level Instance"), *ActorName), EMCPErrorCode::InvalidArgument,
			TEXT("A landscape inside a Level Instance is edited in its source level (ULandscapeInfo::SupportsLandscapeEditing, LandscapeEdit.cpp:2914). Open that level and delete it there."));
	}

	bool bAllowPartitioned = false;
	Params->TryGetBoolField(TEXT("allow_partitioned_world"), bAllowPartitioned);
	const bool bPartitioned = World->IsPartitionedWorld();
	if (bPartitioned && !bAllowPartitioned)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("'%s' is in a World Partition world: streaming proxies that are not loaded cannot be found and would stay on disk"), *ActorName),
			EMCPErrorCode::InvalidArgument,
			TEXT("Load every region the landscape covers, then pass allow_partitioned_world:true (dry_run first: it lists the proxies that will go). Nothing was changed."));
	}

	// ── Collect: spline actors, streaming proxies, then the landscape ──────
	const FGuid Guid = Landscape->GetLandscapeGuid();
	TArray<AActor*> ToDestroy;
	TArray<TSharedPtr<FJsonValue>> Removed;
	if (ULandscapeInfo* Info = Landscape->GetLandscapeInfo())
	{
		for (const TScriptInterface<ILandscapeSplineInterface>& Spline : Info->GetSplineActors())
		{
			AActor* SplineActor = Cast<AActor>(Spline.GetObject());
			if (SplineActor && SplineActor != Landscape && !ToDestroy.Contains(SplineActor))
			{
				ToDestroy.Add(SplineActor);
				Removed.Add(MakeShared<FJsonValueObject>(LandscapeDeleteActorJson(SplineActor, TEXT("spline_actor"))));
			}
		}
		Info->ForEachLandscapeProxy([&](ALandscapeProxy* Proxy)
		{
			if (Proxy != Landscape && !ToDestroy.Contains(Proxy))
			{
				ToDestroy.Add(Proxy);
				Removed.Add(MakeShared<FJsonValueObject>(LandscapeDeleteActorJson(Proxy, TEXT("streaming_proxy"))));
			}
			return true;
		});
	}
	for (AActor* A : ToDestroy)
	{
		const ALandscapeProxy* P = Cast<ALandscapeProxy>(A);
		if (P && !P->GetLandscapeGuid().IsValid())
		{
			return FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("Refused: proxy '%s' of '%s' has no valid LandscapeGuid"), *A->GetActorLabel(), *ActorName),
				EMCPErrorCode::InvalidArgument, TEXT("Destroying it would arm the delayed ULandscapeSubsystem::Tick crash. Nothing was changed."));
		}
	}
	ToDestroy.Add(Landscape);
	Removed.Add(MakeShared<FJsonValueObject>(LandscapeDeleteActorJson(Landscape, TEXT("landscape"))));

	if (FMCPCommonUtils::ParseDryRun(Params))
	{
		TSharedPtr<FJsonObject> Diff = MakeShared<FJsonObject>();
		Diff->SetArrayField(TEXT("actors_removed"), Removed);
		Diff->SetStringField(TEXT("guid"), Guid.ToString());
		Diff->SetBoolField(TEXT("world_partition"), bPartitioned);
		return FMCPCommonUtils::CreateDryRunResponse(Diff);
	}

	// ── Apply ──────────────────────────────────────────────────────────────
	TArray<TWeakObjectPtr<ALandscapeProxy>> Proxies;
	for (AActor* A : ToDestroy)
	{
		if (ALandscapeProxy* P = Cast<ALandscapeProxy>(A)) { Proxies.Add(P); }
	}
	int32 Destroyed = 0;
	TArray<TSharedPtr<FJsonValue>> Failed;
	{
		const FScopedTransaction Transaction(NSLOCTEXT("UnrealMCP", "LandscapeDelete", "MCP: Delete Landscape"));
		for (AActor* A : ToDestroy)
		{
			if (World->EditorDestroyActor(A, /*bShouldModifyLevel=*/true))
			{
				++Destroyed;
			}
			else
			{
				Failed.Add(MakeShared<FJsonValueString>(A->GetName()));
			}
		}
	}

	// ── Verify: every destroyed proxy left the subsystem (the crash precondition is absent) ──
	TArray<TSharedPtr<FJsonValue>> StillRegistered;
	for (const TWeakObjectPtr<ALandscapeProxy>& Weak : Proxies)
	{
		// Destroyed actors stay addressable until GC; the flag is cleared by ULandscapeSubsystem::UnregisterActor.
		ALandscapeProxy* P = Weak.Get(/*bEvenIfPendingKill=*/true);
		if (P && P->bIsRegisteredWithSubsystem)
		{
			StillRegistered.Add(MakeShared<FJsonValueString>(P->GetName()));
		}
	}
	int32 Remaining = 0;
	for (TActorIterator<ALandscapeProxy> It(World); It; ++It)
	{
		if (*It && It->GetLandscapeGuid() == Guid) { ++Remaining; }
	}

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	Result->SetArrayField(TEXT("actors_removed"), Removed);
	Result->SetNumberField(TEXT("destroyed"), Destroyed);
	Result->SetArrayField(TEXT("destroy_failed"), Failed);
	Result->SetNumberField(TEXT("remaining_proxies_with_guid"), Remaining);
	Result->SetBoolField(TEXT("landscape_info_remaining"), ULandscapeInfo::Find(World, Guid) != nullptr);
	Result->SetArrayField(TEXT("still_registered_with_subsystem"), StillRegistered);
	Result->SetBoolField(TEXT("saved"), false);
	Result->SetStringField(TEXT("persist"), TEXT("A level edit: save the level with level_save."));
	if (StillRegistered.Num() > 0)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("%d destroyed landscape proxies are still registered with ULandscapeSubsystem — the delayed Tick crash is armed"), StillRegistered.Num()),
			EMCPErrorCode::Internal,
			TEXT("Save nothing and restart the editor before the next garbage collection. Report this with the editor log: it contradicts the engine source this tool relies on."));
	}
	if (Failed.Num() > 0 || Remaining > 0)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("Landscape '%s' was not fully deleted: %d destroy failures, %d proxies with its guid remain"), *ActorName, Failed.Num(), Remaining),
			EMCPErrorCode::Internal, TEXT("Inspect with landscape_inspect; the actors that were destroyed are gone (undo with the editor's Undo)."));
	}
	Result->SetBoolField(TEXT("success"), true);   // same flat result shape as the other landscape commands
	return Result;
#endif // WITH_EDITOR
}
