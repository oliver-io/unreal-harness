// navigation_project_point / navigation_find_path — satellite of MCPNavigationCommands.cpp
// (which holds the dispatch, the world resolution, navigation_inspect and the list of
// engine headers these calls were written against). Shared helpers:
// MCPNavigationCommands_Internal.h.
//
// Both queries run on the resolved world's own UNavigationSystemV1 INSTANCE. They never
// go through the static Blueprint library (K2_*, *Synchronously) — that is the route
// that raises an engine ensure from Python while PIE runs — and never create nav data.

#include "Commands/MCPNavigationCommands.h"
#include "Commands/MCPCommonUtils.h"
#include "MCPNavigationCommands_Internal.h"

#include "AI/Navigation/NavigationTypes.h"
#include "AI/NavigationSystemBase.h"
#include "Dom/JsonValue.h"
#include "Engine/World.h"
#include "NavigationData.h"
#include "NavigationSystem.h"
#include "NavigationSystemTypes.h"

namespace MCPNavigation
{
	/** Most points one navigation_project_point call accepts. */
	constexpr int32 MaxProjectPoints = 20000;
	/** Most path points returned by navigation_find_path (the count is always reported in full). */
	constexpr int32 MaxPathPointsReturned = 2000;

	/** A vector given as {x,y,z} or [x,y,z]. Anything else is an error — never the origin. */
	static bool ReadVector(const TSharedPtr<FJsonValue>& Value, FVector& Out, FString& OutProblem)
	{
		if (!Value.IsValid() || Value->Type == EJson::Null)
		{
			OutProblem = TEXT("is missing");
			return false;
		}
		double Components[3] = { 0.0, 0.0, 0.0 };
		if (Value->Type == EJson::Object)
		{
			const TSharedPtr<FJsonObject> Obj = Value->AsObject();
			const TCHAR* Keys[3] = { TEXT("x"), TEXT("y"), TEXT("z") };
			for (int32 Index = 0; Index < 3; ++Index)
			{
				if (!Obj.IsValid() || !Obj->TryGetNumberField(Keys[Index], Components[Index]))
				{
					OutProblem = FString::Printf(TEXT("has no numeric '%s'"), Keys[Index]);
					return false;
				}
			}
		}
		else if (Value->Type == EJson::Array)
		{
			const TArray<TSharedPtr<FJsonValue>>& Items = Value->AsArray();
			if (Items.Num() != 3)
			{
				OutProblem = FString::Printf(TEXT("has %d elements, expected 3"), Items.Num());
				return false;
			}
			for (int32 Index = 0; Index < 3; ++Index)
			{
				if (!Items[Index].IsValid() || !Items[Index]->TryGetNumber(Components[Index]))
				{
					OutProblem = FString::Printf(TEXT("element %d is not a number"), Index);
					return false;
				}
			}
		}
		else
		{
			OutProblem = TEXT("must be an object {x,y,z} or a 3-number array");
			return false;
		}
		Out = FVector(Components[0], Components[1], Components[2]);
		return true;
	}

	/**
	 * The nav data a query uses: the one registered for `agent` (a supported-agent
	 * name) when given, else the navigation system's default. Null + OutError when the
	 * world has no navigation to query.
	 */
	static ANavigationData* ResolveNavData(UWorld* World, const TSharedPtr<FJsonObject>& Params, const FString& WorldType,
		UNavigationSystemV1*& OutNavSys, TSharedPtr<FJsonObject>& OutError)
	{
		OutNavSys = FNavigationSystem::GetCurrent<UNavigationSystemV1>(World);
		if (!OutNavSys)
		{
			OutError = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("The %s world '%s' has no navigation system."), *WorldType, *World->GetName()),
				EMCPErrorCode::FeatureDisabled,
				TEXT("Navigation is disabled for this world (project/world settings), or this is a network client that does not load navigation. navigation_inspect reports what each world has; with a dedicated-server PIE session the navmesh lives in the server world."));
			DescribeWorld(OutError, World, WorldType);
			return nullptr;
		}

		FString AgentName;
		const bool bHasAgent = Params.IsValid() && Params->TryGetStringField(TEXT("agent"), AgentName) && !AgentName.IsEmpty();
		ANavigationData* NavData = bHasAgent
			? OutNavSys->GetNavDataForAgentName(FName(*AgentName))
			: OutNavSys->GetDefaultNavDataInstance(FNavigationSystem::DontCreate);
		if (NavData)
		{
			return NavData;
		}

		if (bHasAgent)
		{
			FString Known;
			for (const ANavigationData* Candidate : OutNavSys->NavDataSet)
			{
				if (Candidate)
				{
					if (!Known.IsEmpty())
					{
						Known += TEXT(", ");
					}
					Known += FString::Printf(TEXT("'%s'"), *Candidate->GetConfig().Name.ToString());
				}
			}
			if (Known.IsEmpty())
			{
				Known = TEXT("(none)");
			}
			OutError = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("No navigation data for agent '%s' in the %s world '%s'."), *AgentName, *WorldType, *World->GetName()),
				EMCPErrorCode::InvalidArgument,
				FString::Printf(TEXT("`agent` is a supported-agent name. Nav data present here is for: %s. Omit `agent` to use the default nav data."), *Known));
		}
		else
		{
			OutError = FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("The %s world '%s' has a navigation system but no navigation data (no navmesh)."), *WorldType, *World->GetName()),
				EMCPErrorCode::FeatureDisabled,
				TEXT("Nothing has been built or loaded: the level needs a NavMeshBoundsVolume and a built navmesh (Build > Build Paths, or the RebuildNavigation console command in the editor world). navigation_inspect shows the bounds volumes and nav data."));
		}
		DescribeWorld(OutError, World, WorldType);
		return nullptr;
	}

	/** An optional query extent {x,y,z}; zero / absent = the nav data's default. */
	static bool ReadExtent(const TSharedPtr<FJsonObject>& Params, FVector& OutExtent, bool& bOutHasExtent, TSharedPtr<FJsonObject>& OutError)
	{
		bOutHasExtent = false;
		OutExtent = FVector::ZeroVector;
		const TSharedPtr<FJsonValue> Value = Params.IsValid() ? Params->TryGetField(TEXT("extent")) : nullptr;
		if (!Value.IsValid() || Value->Type == EJson::Null)
		{
			return true;
		}
		FString Problem;
		if (!ReadVector(Value, OutExtent, Problem))
		{
			Problem = FString::Printf(TEXT("`extent` %s."), *Problem);
		}
		else if (OutExtent.X < 0.0 || OutExtent.Y < 0.0 || OutExtent.Z < 0.0)
		{
			Problem = TEXT("`extent` has a negative component.");
		}
		if (!Problem.IsEmpty())
		{
			OutError = FMCPCommonUtils::CreateErrorResponse(
				Problem,
				EMCPErrorCode::InvalidArgument,
				TEXT("`extent` is the half-size {x,y,z} of the search box around each point, in world units, all >= 0. Omit it for the nav data's default query extent."));
			return false;
		}
		bOutHasExtent = !OutExtent.IsNearlyZero();
		return true;
	}

	static const TCHAR* QueryResultText(ENavigationQueryResult::Type QueryResult)
	{
		switch (QueryResult)
		{
		case ENavigationQueryResult::Success: return TEXT("success");
		case ENavigationQueryResult::Fail:    return TEXT("fail");
		case ENavigationQueryResult::Error:   return TEXT("error");
		default:                              return TEXT("invalid");
		}
	}
}

// ---------------------------------------------------------------------------
// navigation_project_point — project points onto the navmesh (batch).
// ---------------------------------------------------------------------------
TSharedPtr<FJsonObject> FMCPNavigationCommands::HandleProjectPoint(const TSharedPtr<FJsonObject>& Params)
{
	using namespace MCPNavigation;

	// Points first: a malformed request is the caller's error whatever the world holds.
	const TArray<TSharedPtr<FJsonValue>>* PointValues = nullptr;
	if (!Params.IsValid() || !Params->TryGetArrayField(TEXT("points"), PointValues) || !PointValues || PointValues->Num() == 0)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			TEXT("`points` is missing or empty."),
			EMCPErrorCode::InvalidArgument,
			TEXT("Pass points: [{x,y,z}, ...] — one or more world locations to project onto the navmesh."));
	}
	if (PointValues->Num() > MaxProjectPoints)
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("%d points in one call; the limit is %d."), PointValues->Num(), MaxProjectPoints),
			EMCPErrorCode::OutOfRange,
			TEXT("Split the points over several calls."));
	}
	TArray<FVector> Points;
	Points.Reserve(PointValues->Num());
	for (int32 Index = 0; Index < PointValues->Num(); ++Index)
	{
		FVector Parsed = FVector::ZeroVector;
		FString Problem;
		if (!ReadVector((*PointValues)[Index], Parsed, Problem))
		{
			return FMCPCommonUtils::CreateErrorResponse(
				FString::Printf(TEXT("points[%d] %s."), Index, *Problem),
				EMCPErrorCode::InvalidArgument,
				TEXT("Every point is {x,y,z} (or [x,y,z]) in world units. Nothing was queried."));
		}
		Points.Add(Parsed);
	}

	TSharedPtr<FJsonObject> Error;
	FVector Extent = FVector::ZeroVector;
	bool bHasExtent = false;
	if (!ReadExtent(Params, Extent, bHasExtent, Error))
	{
		return Error;
	}

	FString WorldType;
	UWorld* World = ResolveWorld(Params, WorldType, Error);
	if (!World)
	{
		return Error;
	}
	UNavigationSystemV1* NavSys = nullptr;
	ANavigationData* NavData = ResolveNavData(World, Params, WorldType, NavSys, Error);
	if (!NavData)
	{
		return Error;
	}

	const FVector ExtentUsed = bHasExtent ? Extent : NavData->GetConfig().DefaultQueryExtent;

	TArray<TSharedPtr<FJsonValue>> Results;
	Results.Reserve(Points.Num());
	int32 ProjectedCount = 0;
	for (const FVector& Point : Points)
	{
		FNavLocation Projected;
		const bool bOnNavmesh = NavSys->ProjectPointToNavigation(Point, Projected, ExtentUsed, NavData);

		TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
		Entry->SetObjectField(TEXT("point"), VecJson(Point));
		Entry->SetBoolField(TEXT("on_navmesh"), bOnNavmesh);
		if (bOnNavmesh)
		{
			++ProjectedCount;
			Entry->SetObjectField(TEXT("location"), VecJson(Projected.Location));
			Entry->SetNumberField(TEXT("distance"), FVector::Dist(Point, Projected.Location));
			Entry->SetNumberField(TEXT("vertical_offset"), Projected.Location.Z - Point.Z);
		}
		else
		{
			Entry->SetField(TEXT("location"), MakeShared<FJsonValueNull>());
		}
		Results.Add(MakeShared<FJsonValueObject>(Entry));
	}

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	DescribeWorld(Result, World, WorldType);
	Result->SetStringField(TEXT("nav_data"), NavData->GetName());
	Result->SetStringField(TEXT("agent_name"), NavData->GetConfig().Name.ToString());
	Result->SetObjectField(TEXT("extent_used"), VecJson(ExtentUsed));
	Result->SetNumberField(TEXT("point_count"), Points.Num());
	Result->SetNumberField(TEXT("on_navmesh_count"), ProjectedCount);
	Result->SetNumberField(TEXT("off_navmesh_count"), Points.Num() - ProjectedCount);
	Result->SetArrayField(TEXT("results"), Results);
	return Result;
}

// ---------------------------------------------------------------------------
// navigation_find_path — complete / partial / none, with length.
// ---------------------------------------------------------------------------
TSharedPtr<FJsonObject> FMCPNavigationCommands::HandleFindPath(const TSharedPtr<FJsonObject>& Params)
{
	using namespace MCPNavigation;

	FVector Start = FVector::ZeroVector;
	FVector End = FVector::ZeroVector;
	FString Problem;
	if (!Params.IsValid() || !ReadVector(Params->TryGetField(TEXT("start")), Start, Problem))
	{
		if (Problem.IsEmpty())
		{
			Problem = TEXT("is missing");
		}
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("`start` %s."), *Problem),
			EMCPErrorCode::InvalidArgument,
			TEXT("Pass start {x,y,z} and end {x,y,z} in world units. Nothing was queried."));
	}
	if (!ReadVector(Params->TryGetField(TEXT("end")), End, Problem))
	{
		return FMCPCommonUtils::CreateErrorResponse(
			FString::Printf(TEXT("`end` %s."), *Problem),
			EMCPErrorCode::InvalidArgument,
			TEXT("Pass start {x,y,z} and end {x,y,z} in world units. Nothing was queried."));
	}
	bool bAllowPartial = true;
	Params->TryGetBoolField(TEXT("allow_partial"), bAllowPartial);
	bool bRequireNavigableEnd = true;
	Params->TryGetBoolField(TEXT("require_navigable_end"), bRequireNavigableEnd);
	bool bIncludePoints = true;
	Params->TryGetBoolField(TEXT("include_points"), bIncludePoints);

	FString WorldType;
	TSharedPtr<FJsonObject> Error;
	UWorld* World = ResolveWorld(Params, WorldType, Error);
	if (!World)
	{
		return Error;
	}
	UNavigationSystemV1* NavSys = nullptr;
	ANavigationData* NavData = ResolveNavData(World, Params, WorldType, NavSys, Error);
	if (!NavData)
	{
		return Error;
	}

	// Where the two ends sit relative to the navmesh — the usual reason for "no path".
	const FVector QueryExtent = NavData->GetConfig().DefaultQueryExtent;
	FNavLocation StartOnNav;
	FNavLocation EndOnNav;
	const bool bStartOnNavmesh = NavSys->ProjectPointToNavigation(Start, StartOnNav, QueryExtent, NavData);
	const bool bEndOnNavmesh = NavSys->ProjectPointToNavigation(End, EndOnNav, QueryExtent, NavData);

	FPathFindingQuery Query(nullptr, *NavData, Start, End);
	Query.SetAllowPartialPaths(bAllowPartial);
	Query.SetRequireNavigableEndLocation(bRequireNavigableEnd);
	const FPathFindingResult PathResult = NavSys->FindPathSync(Query, EPathFindingMode::Regular);

	const bool bHasPath = PathResult.IsSuccessful() && PathResult.Path.IsValid() && PathResult.Path->IsValid();
	const bool bPartial = bHasPath && PathResult.Path->IsPartial();

	TSharedPtr<FJsonObject> Result = MakeShared<FJsonObject>();
	DescribeWorld(Result, World, WorldType);
	Result->SetStringField(TEXT("nav_data"), NavData->GetName());
	Result->SetStringField(TEXT("agent_name"), NavData->GetConfig().Name.ToString());
	Result->SetObjectField(TEXT("start"), VecJson(Start));
	Result->SetObjectField(TEXT("end"), VecJson(End));
	Result->SetNumberField(TEXT("straight_distance"), FVector::Dist(Start, End));
	Result->SetBoolField(TEXT("start_on_navmesh"), bStartOnNavmesh);
	Result->SetBoolField(TEXT("end_on_navmesh"), bEndOnNavmesh);
	if (bStartOnNavmesh)
	{
		Result->SetObjectField(TEXT("start_projected"), VecJson(StartOnNav.Location));
	}
	if (bEndOnNavmesh)
	{
		Result->SetObjectField(TEXT("end_projected"), VecJson(EndOnNav.Location));
	}
	Result->SetStringField(TEXT("query_result"), QueryResultText(PathResult.Result));
	// path: "complete" reaches the end; "partial" stops at the closest reachable point;
	// "none" — no path at all (also what a partial path is when allow_partial is false).
	const TCHAR* Verdict = !bHasPath ? TEXT("none") : (bPartial ? TEXT("partial") : TEXT("complete"));
	Result->SetStringField(TEXT("path"), Verdict);
	Result->SetBoolField(TEXT("path_found"), bHasPath);
	Result->SetBoolField(TEXT("is_complete"), bHasPath && !bPartial);
	Result->SetBoolField(TEXT("is_partial"), bPartial);
	Result->SetBoolField(TEXT("allow_partial"), bAllowPartial);

	if (bHasPath)
	{
		const TArray<FNavPathPoint>& PathPoints = PathResult.Path->GetPathPoints();
		Result->SetNumberField(TEXT("length"), PathResult.Path->GetLength());
		Result->SetNumberField(TEXT("cost"), PathResult.Path->GetCost());
		Result->SetBoolField(TEXT("search_reached_limit"), PathResult.Path->DidSearchReachedLimit());
		Result->SetNumberField(TEXT("point_count"), PathPoints.Num());
		Result->SetObjectField(TEXT("path_end"), VecJson(PathPoints.Last().Location));
		Result->SetNumberField(TEXT("path_end_to_goal_distance"), FVector::Dist(PathPoints.Last().Location, End));
		if (bIncludePoints)
		{
			TArray<TSharedPtr<FJsonValue>> PointsJson;
			const int32 Returned = FMath::Min(PathPoints.Num(), MaxPathPointsReturned);
			PointsJson.Reserve(Returned);
			for (int32 Index = 0; Index < Returned; ++Index)
			{
				PointsJson.Add(MakeShared<FJsonValueObject>(VecJson(PathPoints[Index].Location)));
			}
			Result->SetArrayField(TEXT("points"), PointsJson);
			Result->SetBoolField(TEXT("points_truncated"), Returned < PathPoints.Num());
		}
	}
	else
	{
		Result->SetField(TEXT("length"), MakeShared<FJsonValueNull>());
		Result->SetNumberField(TEXT("point_count"), 0);
	}
	return Result;
}
