#pragma once

// pie_start net mode (GAP-119): net_mode / num_clients / single_process for one session.
// Used by MCPAutomationCommands.cpp (HandleStartPIE, HandleGetPIEState); engine facts at the
// top of MCPPieNetMode.cpp.

#include "CoreMinimal.h"
#include "Dom/JsonObject.h"
#include "Settings/LevelEditorPlaySettings.h"   // EPlayNetMode, ULevelEditorPlaySettings

namespace MCPPieNetMode
{
	/** What the caller asked for. Every field unset = no override: the editor's Play settings, exactly as before. */
	struct FRequest
	{
		TOptional<EPlayNetMode> NetMode;
		TOptional<int32> NumClients;
		TOptional<bool> bSingleProcess;

		bool IsOverride() const { return NetMode.IsSet() || NumClients.IsSet() || bSingleProcess.IsSet(); }
	};

	/** The configuration a session started now would run with (the Play settings CDO overlaid with the request). */
	struct FEffective
	{
		EPlayNetMode NetMode = PIE_Standalone;
		int32 NumClients = 1;
		bool bSingleProcess = true;
		/** The editor setting "Launch Separate Server" (not overridable here): a server even in standalone. */
		bool bLaunchSeparateServer = false;
		/** The engine saves dirty packages first (prompting) because a separate process reads them from disk. */
		bool bLaunchesSeparateProcess = false;
	};

	/** "standalone" | "listen" | "client". */
	FString NetModeName(EPlayNetMode Mode);

	/**
	 * Parse net_mode / num_clients / single_process from pie_start params. Returns null on
	 * success; otherwise the invalid_argument error response to return (nothing started).
	 */
	TSharedPtr<FJsonObject> Parse(const TSharedPtr<FJsonObject>& Params, FRequest& Out);

	/** Game thread. The Play settings CDO overlaid with the request. */
	FEffective Resolve(const FRequest& Request);

	/**
	 * Game thread. Null when the request is not an override, or the override would make the
	 * engine save dirty packages first (a modal save prompt for a caller without hands):
	 * otherwise the asset_dirty error response to return.
	 */
	TSharedPtr<FJsonObject> CheckSeparateProcessSave(const FRequest& Request, const FEffective& Effective);

	/**
	 * Game thread, immediately before RequestPlaySession. Null when the request is not an
	 * override (the engine then copies the CDO, as it always did). Otherwise a transient copy
	 * of the Play settings CDO with the overrides applied — for FRequestPlaySessionParams::
	 * EditorPlaySettings, which the engine copies again at once; the persistent settings are
	 * never written.
	 */
	ULevelEditorPlaySettings* MakeSessionSettings(const FRequest& Request);

	/** pie_start result: net_mode, num_clients, single_process, net_mode_source, launches_separate_process, … */
	void AppendStartResult(const TSharedPtr<FJsonObject>& Result, const FRequest& Request, const FEffective& Effective);

	/** pie_get_state result: net_mode {…} of the running session, worlds[] and world_targeting. Game thread. */
	void AppendState(const TSharedPtr<FJsonObject>& Result, bool bIsRunning);
}
