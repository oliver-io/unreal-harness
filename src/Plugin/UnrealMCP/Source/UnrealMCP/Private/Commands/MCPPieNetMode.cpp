// pie_start net mode (GAP-119) — see MCPPieNetMode.h.
//
// Engine references (UE 5.7 source), read before writing this file:
//   - Editor/UnrealEd/Classes/Settings/LevelEditorPlaySettings.h:93-101 enum EPlayNetMode
//     (PIE_Standalone / PIE_ListenServer / PIE_Client); :373 bLaunchSeparateServer (public);
//     :386 PlayNumberOfClients (meta ClampMin 1, UIMax 64); :502-513 the inline
//     Set/GetPlayNetMode, Set/GetRunUnderOneProcess, Set/GetPlayNumberOfClients.
//   - Editor/UnrealEd/Public/PlayInEditorDataTypes.h:162 FRequestPlaySessionParams::
//     EditorPlaySettings ("nullptr means use the CDO"); :216-292 FPlayInEditorSessionInfo
//     (OriginalRequestParams, PIEInstanceCount, NumClientInstancesCreated, bServerWasLaunched).
//   - Editor/UnrealEd/Private/PlayLevel.cpp:977-992 UEditorEngine::RequestPlaySession — falls
//     back to the CDO, then DUPLICATES whatever it was given (FObjectDuplicationParameters +
//     StaticDuplicateObjectEx into the transient package): a per-session override never
//     touches the persistent settings. :1144 keeps that copy in
//     PlayInEditorSessionInfo->OriginalRequestParams.
//   - PlayLevel.cpp:1156-1177 — not single-process AND (more than one client OR Play As
//     Client) is a separate process, which first calls SaveMapsForPlaySession (:1017-1052):
//     FEditorFileUtils::SaveDirtyPackages with bPromptUserToSave = true, and SaveCurrentLevel
//     for an untitled world — modal prompts, before the harness's unattended guard is armed.
//   - PlayLevel.cpp:2828-2911 — instance order: a server the net mode needs (Play As Client,
//     or bLaunchSeparateServer) is a separate process unless single-process; single-process,
//     PIE context 0 is then a windowless in-process dedicated server (bRunAsDedicated) and
//     the clients follow. Listen server: context 0 is the listen server with a viewport.
//   - Runtime/CoreUObject/Private/UObject/UObjectGlobals.cpp:3141-3154 — duplicating a CDO
//     strips RF_ClassDefaultObject from the copy (the engine itself duplicates the CDO).
//   - Editor/UnrealEd/Public/FileHelpers.h:435 FEditorFileUtils::GetDirtyPackages (world +
//     content); :688 GetFilename(UObject*).
//   - Editor/UnrealEd/Classes/Editor/EditorEngine.h:1821 GetPlayInEditorSessionInfo().
//   - Runtime/Engine/Classes/Engine/Engine.h:333-420 FWorldContext (WorldType, GameViewport,
//     OwningGameInstance, PIEInstance); Engine/GameInstance.h:362 GetNumLocalPlayers;
//     Engine/World.h:3911 UWorld::GetNetMode; Engine/EngineBaseTypes.h:936 ENetMode.

#include "Commands/MCPPieNetMode.h"

#include "Commands/MCPCommonUtils.h"
#include "Editor.h"
#include "Editor/EditorEngine.h"
#include "Engine/Engine.h"
#include "Engine/GameInstance.h"
#include "Engine/World.h"
#include "FileHelpers.h"
#include "PlayInEditorDataTypes.h"
#include "UObject/Package.h"
#include "UObject/UObjectGlobals.h"

// A named namespace, not an anonymous one: in a unity build this file shares a translation
// unit with others that have anonymous-namespace helpers.
namespace MCPPieNetMode::Detail
{
	static bool ParseNetModeName(const FString& Name, EPlayNetMode& Out)
	{
		if (Name == TEXT("standalone")) { Out = PIE_Standalone; return true; }
		if (Name == TEXT("listen"))     { Out = PIE_ListenServer; return true; }
		if (Name == TEXT("client"))     { Out = PIE_Client; return true; }
		return false;
	}

	static FString WorldNetModeName(ENetMode Mode)
	{
		switch (Mode)
		{
		case NM_Standalone:      return TEXT("standalone");
		case NM_DedicatedServer: return TEXT("dedicated_server");
		case NM_ListenServer:    return TEXT("listen_server");
		case NM_Client:          return TEXT("client");
		default:                 return TEXT("unknown");
		}
	}

	/** PlayLevel.cpp:1161-1177 — the configurations the engine runs in a separate process. */
	static bool LaunchesSeparateProcess(EPlayNetMode NetMode, int32 NumClients, bool bSingleProcess)
	{
		return !bSingleProcess && (NumClients > 1 || NetMode == PIE_Client);
	}
}

namespace MCPPieNetMode
{
	FString NetModeName(EPlayNetMode Mode)
	{
		switch (Mode)
		{
		case PIE_ListenServer: return TEXT("listen");
		case PIE_Client:       return TEXT("client");
		default:               return TEXT("standalone");
		}
	}

	TSharedPtr<FJsonObject> Parse(const TSharedPtr<FJsonObject>& Params, FRequest& Out)
	{
		Out = FRequest();
		if (!Params.IsValid())
		{
			return nullptr;
		}

		if (Params->HasField(TEXT("net_mode")))
		{
			FString Name;
			EPlayNetMode Mode = PIE_Standalone;
			if (!Params->TryGetStringField(TEXT("net_mode"), Name) || !Detail::ParseNetModeName(Name, Mode))
			{
				return FMCPCommonUtils::CreateErrorResponse(
					FString::Printf(TEXT("Invalid net_mode '%s'"), *Name),
					EMCPErrorCode::InvalidArgument,
					TEXT("net_mode is one of \"standalone\" (no networking), \"listen\" (the first PIE instance is a listen server with a local player; further clients connect to it) or \"client\" (every PIE instance is a client of a dedicated server). Omit it to use the editor's Play settings. Nothing was started."));
			}
			Out.NetMode = Mode;
		}

		if (Params->HasField(TEXT("num_clients")))
		{
			double Value = 0.0;
			if (!Params->TryGetNumberField(TEXT("num_clients"), Value) ||
				Value != FMath::RoundToDouble(Value) || Value < 1.0 || Value > 64.0)
			{
				return FMCPCommonUtils::CreateErrorResponse(
					TEXT("Invalid num_clients"),
					EMCPErrorCode::InvalidArgument,
					TEXT("num_clients is an integer from 1 to 64 (the Play settings' own range): the number of PIE client instances. A dedicated server (net_mode \"client\") is not counted. Nothing was started."));
			}
			Out.NumClients = static_cast<int32>(Value);
		}

		if (Params->HasField(TEXT("single_process")))
		{
			bool bValue = true;
			if (!Params->TryGetBoolField(TEXT("single_process"), bValue))
			{
				return FMCPCommonUtils::CreateErrorResponse(
					TEXT("Invalid single_process"),
					EMCPErrorCode::InvalidArgument,
					TEXT("single_process is a boolean: true runs every PIE instance (and a dedicated server) inside the editor process; false starts extra clients and a dedicated server as separate processes. Nothing was started."));
			}
			Out.bSingleProcess = bValue;
		}
		return nullptr;
	}

	FEffective Resolve(const FRequest& Request)
	{
		const ULevelEditorPlaySettings* Settings = GetDefault<ULevelEditorPlaySettings>();
		FEffective E;
		EPlayNetMode Mode = PIE_Standalone;
		Settings->GetPlayNetMode(Mode);
		int32 NumClients = 1;
		Settings->GetPlayNumberOfClients(NumClients);
		bool bSingleProcess = true;
		Settings->GetRunUnderOneProcess(bSingleProcess);

		E.NetMode = Request.NetMode.IsSet() ? Request.NetMode.GetValue() : Mode;
		E.NumClients = Request.NumClients.IsSet() ? Request.NumClients.GetValue() : NumClients;
		E.bSingleProcess = Request.bSingleProcess.IsSet() ? Request.bSingleProcess.GetValue() : bSingleProcess;
		E.bLaunchSeparateServer = Settings->bLaunchSeparateServer;
		E.bLaunchesSeparateProcess = Detail::LaunchesSeparateProcess(E.NetMode, E.NumClients, E.bSingleProcess);
		return E;
	}

	TSharedPtr<FJsonObject> CheckSeparateProcessSave(const FRequest& Request, const FEffective& Effective)
	{
		if (!Request.IsOverride() || !Effective.bLaunchesSeparateProcess || !GEditor)
		{
			return nullptr;
		}
		TArray<UPackage*> Dirty;
		FEditorFileUtils::GetDirtyPackages(Dirty);
		UWorld* EditorWorld = GEditor->GetEditorWorldContext().World();
		const bool bUntitledMap = EditorWorld && FEditorFileUtils::GetFilename(EditorWorld).IsEmpty();
		if (Dirty.Num() == 0 && !bUntitledMap)
		{
			return nullptr;
		}

		TArray<TSharedPtr<FJsonValue>> Names;
		for (const UPackage* Package : Dirty)
		{
			if (Package && Names.Num() < 20)
			{
				Names.Add(MakeShared<FJsonValueString>(Package->GetName()));
			}
		}
		TSharedPtr<FJsonObject> Err = FMCPCommonUtils::CreateErrorResponse(
			bUntitledMap
				? FString(TEXT("PIE not started: this net mode launches a separate process and the editor's map has never been saved"))
				: FString::Printf(TEXT("PIE not started: this net mode launches a separate process and %d package(s) have unsaved changes"), Dirty.Num()),
			EMCPErrorCode::AssetDirty,
			TEXT("With single_process false, more than one client or net_mode \"client\" starts a separate process, and the engine first saves every dirty package behind a blocking save prompt (an untitled map behind a Save As dialog). Save them (asset_save / level_save), or pass single_process:true to keep every instance in the editor process. Nothing was started."));
		Err->SetArrayField(TEXT("dirty_packages"), Names);
		Err->SetNumberField(TEXT("dirty_package_count"), Dirty.Num());
		Err->SetBoolField(TEXT("untitled_map"), bUntitledMap);
		return Err;
	}

	ULevelEditorPlaySettings* MakeSessionSettings(const FRequest& Request)
	{
		if (!Request.IsOverride())
		{
			return nullptr;
		}
		// The same copy the engine makes of the CDO in RequestPlaySession (PlayLevel.cpp:989-991).
		// Not GC-rooted: it is handed to RequestPlaySession in the same tick, which copies it
		// again and keeps that copy alive.
		FObjectDuplicationParameters DuplicationParams(GetMutableDefault<ULevelEditorPlaySettings>(), GetTransientPackage());
		ULevelEditorPlaySettings* Settings = CastChecked<ULevelEditorPlaySettings>(StaticDuplicateObjectEx(DuplicationParams));
		if (Request.NetMode.IsSet())
		{
			Settings->SetPlayNetMode(Request.NetMode.GetValue());
		}
		if (Request.NumClients.IsSet())
		{
			Settings->SetPlayNumberOfClients(Request.NumClients.GetValue());
		}
		if (Request.bSingleProcess.IsSet())
		{
			Settings->SetRunUnderOneProcess(Request.bSingleProcess.GetValue());
		}
		return Settings;
	}

	void AppendStartResult(const TSharedPtr<FJsonObject>& Result, const FRequest& Request, const FEffective& Effective)
	{
		Result->SetStringField(TEXT("net_mode"), NetModeName(Effective.NetMode));
		Result->SetNumberField(TEXT("num_clients"), Effective.NumClients);
		Result->SetBoolField(TEXT("single_process"), Effective.bSingleProcess);
		Result->SetStringField(TEXT("net_mode_source"), Request.IsOverride() ? TEXT("request") : TEXT("editor_settings"));
		Result->SetBoolField(TEXT("launches_separate_process"), Effective.bLaunchesSeparateProcess);
		Result->SetBoolField(TEXT("launch_separate_server_setting"), Effective.bLaunchSeparateServer);
		if (Effective.NetMode != PIE_Standalone || Effective.NumClients > 1 || Effective.bLaunchSeparateServer)
		{
			Result->SetStringField(TEXT("net_mode_note"),
				TEXT("Several PIE worlds may run (net_mode client + single_process: context 0 is a windowless dedicated server). Most harness tools act on the FIRST PIE world; pie_get_state lists worlds[] and world_targeting (docs/BUGS.md GAP-120)."));
		}
	}

	void AppendState(const TSharedPtr<FJsonObject>& Result, bool bIsRunning)
	{
		if (!bIsRunning || !GEditor || !GEngine)
		{
			return;
		}

		const TOptional<FPlayInEditorSessionInfo> Info = GEditor->GetPlayInEditorSessionInfo();
		if (Info.IsSet() && Info->OriginalRequestParams.EditorPlaySettings)
		{
			const ULevelEditorPlaySettings* Settings = Info->OriginalRequestParams.EditorPlaySettings;
			EPlayNetMode Mode = PIE_Standalone;
			Settings->GetPlayNetMode(Mode);
			int32 NumClients = 1;
			Settings->GetPlayNumberOfClients(NumClients);
			bool bSingleProcess = true;
			Settings->GetRunUnderOneProcess(bSingleProcess);

			TSharedPtr<FJsonObject> Net = MakeShared<FJsonObject>();
			Net->SetStringField(TEXT("net_mode"), NetModeName(Mode));
			Net->SetNumberField(TEXT("num_clients"), NumClients);
			Net->SetBoolField(TEXT("single_process"), bSingleProcess);
			Net->SetBoolField(TEXT("launch_separate_server_setting"), Settings->bLaunchSeparateServer);
			Net->SetBoolField(TEXT("server_in_separate_process"), Info->bServerWasLaunched);
			Net->SetNumberField(TEXT("pie_instances"), Info->PIEInstanceCount);
			Net->SetNumberField(TEXT("client_instances_created"), Info->NumClientInstancesCreated);
			Result->SetObjectField(TEXT("net_mode"), Net);
		}

		TArray<TSharedPtr<FJsonValue>> Worlds;
		FString FirstWorld;
		for (const FWorldContext& Context : GEngine->GetWorldContexts())
		{
			UWorld* World = Context.World();
			if (Context.WorldType != EWorldType::PIE || !World)
			{
				continue;
			}
			const ENetMode WorldNetMode = World->GetNetMode();
			TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
			Entry->SetNumberField(TEXT("pie_instance"), Context.PIEInstance);
			Entry->SetStringField(TEXT("world_name"), World->GetName());
			Entry->SetStringField(TEXT("net_mode"), Detail::WorldNetModeName(WorldNetMode));
			Entry->SetBoolField(TEXT("has_authority"), WorldNetMode != NM_Client);
			Entry->SetBoolField(TEXT("has_viewport"), Context.GameViewport != nullptr);
			Entry->SetNumberField(TEXT("local_players"),
				Context.OwningGameInstance ? Context.OwningGameInstance->GetNumLocalPlayers() : 0);
			Entry->SetBoolField(TEXT("first"), Worlds.Num() == 0);
			if (Worlds.Num() == 0)
			{
				FirstWorld = World->GetName();
			}
			Worlds.Add(MakeShared<FJsonValueObject>(Entry));
		}
		Result->SetArrayField(TEXT("worlds"), Worlds);

		if (Worlds.Num() > 1)
		{
			TSharedPtr<FJsonObject> Targeting = MakeShared<FJsonObject>();
			Targeting->SetStringField(TEXT("first_pie_world"), FirstWorld);
			Targeting->SetStringField(TEXT("note"),
				TEXT("Several PIE worlds are running and there is no world selector yet (docs/BUGS.md GAP-120). The FIRST PIE world (worlds[].first) is what pie_query, editor_console_exec, editor_python_run, pie_inject_input_action, ai_* and kinematics_* act on; actor_spawn world:pie and Python mcp_pie_world use the AUTHORITY world; pie_send_keystrokes / pie_send_mouse use the first world with a VIEWPORT unless given pie_instance (protocol 17), mcp_widget_rect the first world with a viewport; editor_screenshot captures GEngine->GameViewport; pie_capture_from_pose uses the first local player. Under net_mode client + single_process the first PIE world is the dedicated server (no local player, no viewport)."));
			Result->SetObjectField(TEXT("world_targeting"), Targeting);
		}
	}
}
