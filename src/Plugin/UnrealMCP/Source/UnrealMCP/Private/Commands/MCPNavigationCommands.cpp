// navigation_inspect / navigation_project_point / navigation_find_path — read-only
// navigation queries against the editor world or a running PIE world.
//
// Implementation split across 2 .cpp files:
//   MCPNavigationCommands.cpp          (this file) dispatch, world resolution, navigation_inspect
//   MCPNavigationCommands_Queries.cpp  navigation_project_point, navigation_find_path
// Shared helpers are declared in MCPNavigationCommands_Internal.h.
//
// Engine references (UE 5.7), read before writing these files:
//   - Runtime/Engine/Classes/AI/NavigationSystemBase.h — FNavigationSystem::GetCurrent<T>(UWorld*):
//     Cast<T>(World->GetNavigationSystem()); null when the world has no navigation system.
//   - Runtime/NavigationSystem/Public/NavigationSystem.h (UNavigationSystemV1):
//       NavDataSet (public), GetDefaultNavDataInstance(FNavigationSystem::DontCreate) — picks
//       the main nav data among the registered ones, never spawns one;
//       GetNavDataForAgentName(FName); GetSupportedAgents(); GetNavigationBounds();
//       IsNavigationBuildInProgress();
//       ProjectPointToNavigation(Point, FNavLocation&, Extent, const ANavigationData*, Filter) const —
//       an invalid (zero) extent means "the nav data's DefaultQueryExtent" (NavigationSystem.cpp:2130);
//       FindPathSync(FPathFindingQuery, Mode) — NavData->FindPath (NavigationSystem.cpp:1859).
//   - Runtime/NavigationSystem/Public/NavigationSystemTypes.h — FPathFindingQuery(const UObject*
//       Owner, const ANavigationData&, Start, End, ...): uses the nav data's default query filter
//       and agent config; SetAllowPartialPaths / SetRequireNavigableEndLocation.
//   - Runtime/NavigationSystem/Public/NavigationData.h — FPathFindingResult {Path, Result,
//       IsSuccessful(), IsPartial()}; FNavigationPath::{IsValid, IsPartial, DidSearchReachedLimit,
//       GetLength, GetCost, GetPathPoints}; ANavigationData::{GetConfig, GetBounds}.
//   - Runtime/NavigationSystem/Public/NavMesh/RecastNavMesh.h — ARecastNavMesh::GetNavMeshTilesCount.
//   - Runtime/Engine/Classes/AI/Navigation/NavigationTypes.h — FNavLocation, FNavDataConfig
//       (Name, AgentRadius, AgentHeight, DefaultQueryExtent), ENavigationQueryResult.
//   - Runtime/Engine/Classes/AI/Navigation/NavigationBounds.h — FNavigationBounds {AreaBox, Level}.
//
// Nothing here mutates the world: no nav data is created, nothing is rebuilt.

#include "Commands/MCPNavigationCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPNavigationCommands_Internal.h"

#include "AI/Navigation/NavigationBounds.h"
#include "AI/Navigation/NavigationTypes.h"
#include "AI/NavigationSystemBase.h"
#include "Dom/JsonValue.h"
#include "Editor.h"
#include "Engine/Engine.h"
#include "Engine/Level.h"
#include "Engine/World.h"
#include "NavMesh/RecastNavMesh.h"
#include "NavigationData.h"
#include "NavigationSystem.h"

namespace MCPNavigation
{
	TSharedPtr<FJsonObject> VecJson(const FVector& V)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetNumberField(TEXT("x"), V.X);
		Obj->SetNumberField(TEXT("y"), V.Y);
		Obj->SetNumberField(TEXT("z"), V.Z);
		return Obj;
	}

	static TSharedPtr<FJsonObject> BoxJson(const FBox& Box)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetObjectField(TEXT("min"), VecJson(Box.Min));
		Obj->SetObjectField(TEXT("max"), VecJson(Box.Max));
		return Obj;
	}

	static const TCHAR* NetModeText(const UWorld* World)
	{
		switch (World->GetNetMode())
		{
		case NM_Standalone:      return TEXT("standalone");
		case NM_DedicatedServer: return TEXT("dedicated_server");
		case NM_ListenServer:    return TEXT("listen_server");
		case NM_Client:          return TEXT("client");
		default:                 return TEXT("unknown");
		}
	}

	static bool WorldHasNavData(UWorld* World)
	{
		const UNavigationSystemV1* NavSys = FNavigationSystem::GetCurrent<UNavigationSystemV1>(World);
		return NavSys != nullptr && NavSys->NavDataSet.Num() > 0;
	}

	UWorld* ResolveWorld(const TSharedPtr<FJsonObject>& Params, FString& OutWorldType, TSharedPtr<FJsonObject>& OutError)
	{
		FString Requested = TEXT("auto");
		if (Params.IsValid())
		{
			Params->TryGetStringField(TEXT("world"), Requested);
		}
		Requested = Requested.ToLower();
		if (Requested != TEXT("auto") && Requested != TEXT("editor") && Requested != TEXT("pie"))
		{
			OutError = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("Unknown world '%s'."), *Requested),
				EMCPErrorCode::InvalidArgument,
				TEXT("`world` is \"auto\" (a running PIE world if there is one, else the editor world), \"editor\" or \"pie\"."));
			return nullptr;
		}
		if (!GEditor || !GEngine)
		{
			OutError = FMCPCommonUtils::CreateErrorResponse(
				TEXT("The editor is not available."),
				EMCPErrorCode::Internal,
				TEXT("GEditor / GEngine is null — the editor is shutting down or has not finished initializing."));
			return nullptr;
		}

		if (Requested != TEXT("editor"))
		{
			UWorld* FirstPie = nullptr;
			UWorld* WithNavData = nullptr;
			UWorld* AuthorityWithNavData = nullptr;
			for (const FWorldContext& Context : GEngine->GetWorldContexts())
			{
				UWorld* World = Context.World();
				if (Context.WorldType != EWorldType::PIE || !World)
				{
					continue;
				}
				if (!FirstPie)
				{
					FirstPie = World;
				}
				if (WorldHasNavData(World))
				{
					if (!WithNavData)
					{
						WithNavData = World;
					}
					if (!AuthorityWithNavData && World->GetNetMode() != NM_Client)
					{
						AuthorityWithNavData = World;
					}
				}
			}
			UWorld* Pie = AuthorityWithNavData ? AuthorityWithNavData : (WithNavData ? WithNavData : FirstPie);
			if (Pie)
			{
				OutWorldType = TEXT("pie");
				return Pie;
			}
			if (Requested == TEXT("pie"))
			{
				OutError = FMCPCommonUtils::CreateErrorResponse(
					TEXT("PIE is not running — there is no PIE world to query."),
					EMCPErrorCode::NotInPie,
					TEXT("Start PIE (pie_start), or pass world:\"editor\" (or omit `world`) to query the editor world."));
				return nullptr;
			}
		}

		if (UWorld* EditorWorld = GEditor->GetEditorWorldContext().World())
		{
			OutWorldType = TEXT("editor");
			return EditorWorld;
		}
		OutError = FMCPCommonUtils::CreateErrorResponse(
			TEXT("No editor world is available."),
			EMCPErrorCode::Internal,
			TEXT("GetEditorWorldContext().World() is null. Open a level and retry."));
		return nullptr;
	}

	void DescribeWorld(const TSharedPtr<FJsonObject>& Result, const UWorld* World, const FString& WorldType)
	{
		Result->SetStringField(TEXT("world_type"), WorldType);
		Result->SetStringField(TEXT("world_name"), World->GetName());
		Result->SetStringField(TEXT("map"), World->GetOutermost()->GetName());
		Result->SetStringField(TEXT("net_mode"), NetModeText(World));
	}

	static TSharedPtr<FJsonObject> DescribeNavData(const ANavigationData* NavData, const ANavigationData* MainNavData)
	{
		TSharedPtr<FJsonObject> Obj = MakeShared<FJsonObject>();
		Obj->SetStringField(TEXT("name"), NavData->GetName());
		Obj->SetStringField(TEXT("class"), NavData->GetClass()->GetName());
		Obj->SetBoolField(TEXT("is_default"), NavData == MainNavData);
		const FNavDataConfig& Config = NavData->GetConfig();
		Obj->SetStringField(TEXT("agent_name"), Config.Name.ToString());
		Obj->SetNumberField(TEXT("agent_radius"), Config.AgentRadius);
		Obj->SetNumberField(TEXT("agent_height"), Config.AgentHeight);
		Obj->SetObjectField(TEXT("default_query_extent"), VecJson(Config.DefaultQueryExtent));
		if (const ULevel* Level = NavData->GetLevel())
		{
			Obj->SetStringField(TEXT("level"), Level->GetOutermost()->GetName());
		}

		const FBox Bounds = NavData->GetBounds();
		const bool bBoundsValid = Bounds.IsValid != 0;
		if (bBoundsValid)
		{
			Obj->SetObjectField(TEXT("bounds"), BoxJson(Bounds));
		}
		else
		{
			Obj->SetField(TEXT("bounds"), MakeShared<FJsonValueNull>());
		}

		// "Is there anything to walk on": tiles for a Recast navmesh (the bounds box is
		// valid as soon as a bounds volume exists, built or not); valid bounds otherwise.
		bool bHasGeometry = bBoundsValid;
		if (const ARecastNavMesh* Recast = Cast<ARecastNavMesh>(NavData))
		{
			const int32 TileCount = Recast->GetNavMeshTilesCount();
			Obj->SetNumberField(TEXT("tile_count"), TileCount);
			bHasGeometry = TileCount > 0;
		}
		Obj->SetBoolField(TEXT("has_geometry"), bHasGeometry);
		return Obj;
	}
}

TSharedPtr<FJsonObject> FMCPNavigationCommands::HandleCommand(const FString& CommandType, const TSharedPtr<FJsonObject>& Params)
{
	if (CommandType == TEXT("navigation_inspect"))
	{
		return HandleInspect(Params);
	}
	if (CommandType == TEXT("navigation_project_point"))
	{
		return HandleProjectPoint(Params);
	}
	if (CommandType == TEXT("navigation_find_path"))
	{
		return HandleFindPath(Params);
	}
	return FMCPCommonUtils::CreateErrorResponse(
		FString::Printf(TEXT("Unknown navigation command: %s"), *CommandType),
		EMCPErrorCode::InvalidArgument,
		TEXT("Navigation commands are navigation_inspect, navigation_project_point and navigation_find_path."));
}

// ---------------------------------------------------------------------------
// navigation_inspect — what navigation does this world have?
// ---------------------------------------------------------------------------
TSharedPtr<FJsonObject> FMCPNavigationCommands::HandleInspect(const TSharedPtr<FJsonObject>& Params)
{
	using namespace MCPNavigation;

	FString WorldType;
	TSharedPtr<FJsonObject> Error;
	UWorld* World = ResolveWorld(Params, WorldType, Error);
	if (!World)
	{
		return Error;
	}

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	DescribeWorld(Result, World, WorldType);

	UNavigationSystemV1* NavSys = FNavigationSystem::GetCurrent<UNavigationSystemV1>(World);
	Result->SetBoolField(TEXT("has_navigation_system"), NavSys != nullptr);

	TArray<TSharedPtr<FJsonValue>> NavDataJson;
	TArray<TSharedPtr<FJsonValue>> BoundsJson;
	TArray<TSharedPtr<FJsonValue>> AgentsJson;
	bool bHasNavmesh = false;
	bool bBuildInProgress = false;
	FString DefaultNavDataName;

	if (NavSys)
	{
		Result->SetStringField(TEXT("navigation_system_class"), NavSys->GetClass()->GetName());

		const ANavigationData* MainNavData = NavSys->GetDefaultNavDataInstance(FNavigationSystem::DontCreate);
		if (MainNavData)
		{
			DefaultNavDataName = MainNavData->GetName();
		}
		for (const ANavigationData* NavData : NavSys->NavDataSet)
		{
			if (!NavData)
			{
				continue;
			}
			const TSharedPtr<FJsonObject> Entry = DescribeNavData(NavData, MainNavData);
			bool bHasGeometry = false;
			Entry->TryGetBoolField(TEXT("has_geometry"), bHasGeometry);
			bHasNavmesh |= bHasGeometry;
			NavDataJson.Add(MakeShared<FJsonValueObject>(Entry));
		}

		for (const FNavigationBounds& VolumeBounds : NavSys->GetNavigationBounds())
		{
			TSharedPtr<FJsonObject> Entry = BoxJson(VolumeBounds.AreaBox);
			if (const ULevel* Level = VolumeBounds.Level.Get())
			{
				Entry->SetStringField(TEXT("level"), Level->GetOutermost()->GetName());
			}
			BoundsJson.Add(MakeShared<FJsonValueObject>(Entry));
		}

		for (const FNavDataConfig& Agent : NavSys->GetSupportedAgents())
		{
			TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
			Entry->SetStringField(TEXT("name"), Agent.Name.ToString());
			Entry->SetNumberField(TEXT("radius"), Agent.AgentRadius);
			Entry->SetNumberField(TEXT("height"), Agent.AgentHeight);
			AgentsJson.Add(MakeShared<FJsonValueObject>(Entry));
		}

		bBuildInProgress = NavSys->IsNavigationBuildInProgress();
	}

	Result->SetBoolField(TEXT("has_navmesh"), bHasNavmesh);
	Result->SetBoolField(TEXT("build_in_progress"), bBuildInProgress);
	Result->SetStringField(TEXT("default_nav_data"), DefaultNavDataName);
	Result->SetArrayField(TEXT("nav_data"), NavDataJson);
	Result->SetNumberField(TEXT("nav_data_count"), NavDataJson.Num());
	Result->SetArrayField(TEXT("bounds_volumes"), BoundsJson);
	Result->SetNumberField(TEXT("bounds_volume_count"), BoundsJson.Num());
	Result->SetArrayField(TEXT("supported_agents"), AgentsJson);
	return Result;
}
