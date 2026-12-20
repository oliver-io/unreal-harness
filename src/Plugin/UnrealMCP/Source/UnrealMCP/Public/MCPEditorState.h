#pragma once

#include "CoreMinimal.h"
#include "Json.h"

/**
 * Editor state the bridge must be able to report (and act on) while the game
 * thread is NOT available to run a command.
 *
 * Every ordinary command is dispatched to the game thread and the bridge's single
 * server thread waits for it. That breaks down in exactly one important case: an
 * engine MODAL dialog. `FSlateApplication::AddModalWindow` runs its own loop on
 * the game thread until the dialog closes; the engine tick — and with it the
 * ticker that runs MCP commands — is paused for as long as it is up. A queued
 * command never starts, the server thread never returns, and from outside the
 * editor looks dead.
 *
 * The one hook that still fires is `FSlateApplication::GetOnModalLoopTickEvent()`,
 * broadcast on the game thread on every iteration of that modal loop. This module
 * subscribes to it and
 *   - keeps a thread-safe description of the dialog (title, text, buttons) that
 *     `mcp_status` — answered on the server thread — can report,
 *   - lets the server thread detect "a modal is blocking" and give up on a queued
 *     command instead of waiting forever,
 *   - services a dismissal request (`editor_modal_dismiss`) from inside the loop.
 *
 * It also holds the small amount of other state `mcp_status` reports from the
 * server thread (the editor's loaded map, the process id, the plugin protocol
 * level) and the PIE-start bookkeeping that keeps an MCP-started PIE session from
 * raising the blocking "Blueprint Compilation Errors" dialog in the first place.
 *
 * Functions are game-thread unless marked "any thread".
 */
namespace MCPEditorState
{
	/**
	 * Feature level of this plugin binary, reported as `mcp_status.protocol`. The MCP
	 * server refuses parameters that an older binary would silently ignore. Bump it
	 * when a command gains a parameter that changes WHAT HAPPENS.
	 *   1 — (implicit) binaries that predate the field.
	 *   2 — modal dialogs, asset_save all_dirty/dry_run, actor_spawn world,
	 *       pie_send_keystrokes game_only, pie_start fail_on_blueprint_errors,
	 *       editor_python_run session, bp_inspect graph_guid/node_guid.
	 *   3 — per-session editor-map record (pie_stop reports it; restore_editor_map
	 *       relies on it), statetree_transition_add index / statetree_transition_move,
	 *       editor_modal_dismiss settled state, pie_capture_from_pose pose check,
	 *       editor_python_run mcp_pie_world().
	 *   4 — per-command wait budget (top-level `wait_budget_ms` on the wire) with
	 *       mcp_status.game_thread_command / python_in_flight; pie_capture_from_pose
	 *       verifies the pose against the frame that was actually rendered and
	 *       reports it (rendered_pose).
	 *   5 — LINE FRAMING on the wire (Private/MCPWireFraming.h): every command and every
	 *       reply is one JSON object on one line ended by a line feed, and a command is
	 *       parsed only once its terminator arrived. An unterminated command (a sender
	 *       older than this level) is answered with an explicit error, never parsed.
	 *       Also: navigation_query, bp_set_component_property dry_run,
	 *       pie_capture_from_pose viewport_size / degenerate-viewport refusal.
	 *   6 — UNATTENDED MODE (Private/MCPUnattended.h): editor_set_unattended, mcp_status /
	 *       pie_get_state `unattended` {throttle, frame_rate} + pie_get_state `pie_window`,
	 *       the CPU-throttle opt-out for unattended mode and harness-started PIE, the
	 *       non-activating PIE window; pie_capture_from_pose render (auto|window|offscreen),
	 *       width/height, require_ui and the offscreen render path; pie_send_mouse refuses a
	 *       minimized PIE window (requires_visible_window).
	 *   7 — mesh_set_collision without `shape` (a collision_trace_flag-only change that keeps
	 *       the authored simple collision) and its dry_run; pie_send_mouse event_type "wheel"
	 *       + wheel_delta. Older binaries refuse all three themselves (missing shape /
	 *       dry_run_unsupported / invalid event_type), so the server does not gate them.
	 *   8 — UMCPPythonLibrary::GetWidgetGeometry + the `mcp_widget_rect()` helper that
	 *       editor_python_run pre-defines (GAP-115): a UMG widget's laid-out rect read in
	 *       C++, in desktop and PIE-viewport pixels. Python-only; on an older binary the
	 *       script raises NameError itself, so the server does not gate it.
	 *   9 — pie_start net_mode (standalone|listen|client) / num_clients / single_process: a
	 *       per-session override of the Play settings' net mode (GAP-119, MCPPieNetMode.h);
	 *       pie_get_state net_mode {…}, worlds[] and world_targeting. An older binary ignores
	 *       the parameters and plays whatever the Play settings say, so the server refuses them
	 *       below this level.
	 *  10 — editor_gpu_sample (start | read | cancel): per-frame frame / game / render / RHI /
	 *       GPU ms, draw calls and primitives over N engine frames from the core ticker, with an
	 *       optional CSV capture for the GPU pass breakdown (Private/Commands/MCPGpuProfile.h);
	 *       editor_perf_snapshot `last_frame`. An older binary answers "Unknown command", so the
	 *       server refuses editor_gpu_sample below this level with feature_disabled.
	 *  11 — pie_start window_width / window_height: the size of THIS session's PIE window
	 *       (GAP-131, Private/Commands/MCPPieWindowSize.h) — set on the session's copy of the
	 *       Play settings; the window fields the engine saves at PIE end are restored after the
	 *       session; the result reports window_size / window_size_source. An older binary
	 *       ignores the parameters and opens the Play settings' size, so the server refuses
	 *       them below this level.
	 *  12 — pie_tooltip_read / pie_tooltip_show / pie_tooltip_capture / pie_tooltip_hide: a UMG
	 *       widget's tooltip in PIE — read (UMG + Slate + the tooltip a resting cursor would
	 *       get), shown through FSlateApplication::SpawnToolTip and held, captured with its
	 *       tooltip window composited over the PIE viewport, hidden (GAP-132,
	 *       Public/Commands/MCPPieTooltip.h). An older binary answers "Unknown command", so the
	 *       server refuses them below this level with feature_disabled.
	 *  13 — UMCPPythonLibrary::RenameObjectChecked + the `mcp_rename(obj, new_name)` helper
	 *       that editor_python_run pre-defines (GAP-133): a rename inside the object's outer
	 *       that refuses a taken name — also one a deleted actor still holds — instead of the
	 *       engine's fatal "Renaming an object on top of an existing object". Python-only; on an
	 *       older binary the script raises NameError itself, so the server does not gate it.
	 *  14 — ai_get_awareness `component_class`: the pawn component to read, resolved by
	 *       FMCPCommonUtils::ResolveClass and matched with IsA (absent: the original
	 *       "CombatAwareness" class-name substring match). An older binary ignores the
	 *       parameter and silently applies the substring match, so the server refuses it
	 *       below this level with feature_disabled.
	 *  15 — anim_skeletal_mesh_set_skeleton: assign an existing Skeleton to a SkeletalMesh
	 *       behind a bone-compatibility gate (GAP-135,
	 *       Private/Commands/MCPSkeletalMeshCommands_SetSkeleton.cpp). An older binary answers
	 *       "Unknown skeletal-mesh command" / "Unknown command", so the server refuses the tool
	 *       below this level with feature_disabled.
	 *  16 — landscape_create_from_heightmap and landscape_delete: author a landscape from a
	 *       uint16 height grid (ALandscapeProxy::Import) and delete one without arming the
	 *       bare-landscape ULandscapeSubsystem::Tick crash
	 *       (Private/Commands/MCPLandscapeCommands_Create.cpp / _Delete.cpp). An older binary
	 *       answers "Unknown command", so the server refuses both tools below this level with
	 *       feature_disabled.
	 *  17 — pie_send_mouse / pie_send_keystrokes `pie_instance`: the PIE world to send to, by
	 *       FWorldContext::PIEInstance (Private/Commands/MCPPieInput_Internal.h
	 *       ResolveRequestedPieInstance). The mouse event is mapped through that instance's window
	 *       and refused (engine_busy, window_covered) when Slate would hand it to another window
	 *       (captor or hit test); a key is refused when keyboard focus is outside that instance's
	 *       viewport. Results report pie_instance / pie_window / receiving_window / event_route. An
	 *       older binary ignores the parameter and sends to the first PIE world with a viewport, so
	 *       the server refuses it below this level with feature_disabled.
	 *  18 — rvt_create / rvt_inspect / rvt_volume_fit / landscape_set_virtual_textures: a
	 *       RuntimeVirtualTexture asset, the volume that places it (fitted with the editor's own
	 *       Set Bounds) and the landscape list that draws into it
	 *       (Private/Commands/MCPVirtualTextureCommands.cpp); and material_add_expression
	 *       expression_type RuntimeVirtualTextureOutput / PixelNormalWS. An older binary answers
	 *       "Unknown command" / "Unknown expression type", so the server refuses the four tools
	 *       below this level with feature_disabled.
	 *  19 — fab_login_status / fab_remote_library_list / fab_remote_asset_detail /
	 *       fab_remote_download / fab_remote_job_status: the owner's online Fab library and pack
	 *       downloads through the engine's Fab plugin and the session the owner signed into
	 *       (Private/Commands/MCPFabCommands.cpp). An older binary answers "Unknown command", so
	 *       the server refuses the fab_remote_* tools and fab_login_status below this level with
	 *       feature_disabled.
	 */
	constexpr int32 PluginProtocol = 19;

	/**
	 * Bind whatever can be bound right now. Idempotent — call it at subsystem
	 * initialization (Slate may not exist yet) and again once the editor is
	 * interactive (bEditorInteractive true starts the editor-map cache refresh).
	 */
	void Startup(bool bEditorInteractive);
	void Shutdown();

	/**
	 * Any thread. Adds `protocol`, `pid`, `editor_map`, `modal_dialog`,
	 * `game_thread_command` and `python_in_flight` to an mcp_status result.
	 */
	void AppendStatus(const TSharedRef<FJsonObject>& Result);

	// ── Game-thread command in flight ───────────────────────────────────────
	//
	// The bridge runs one command at a time on the game thread and its single server
	// thread waits for it. When that wait runs out of budget the caller is answered
	// (`timeout`) but the command itself cannot be stopped — it keeps running on the
	// game thread. This record is how the server thread knows that, so it can refuse
	// later commands at once (instead of queueing each one behind a dead wait) and
	// report the situation through mcp_status.

	/** Game thread. The bridge calls this as a command's handler starts. */
	void BeginGameThreadCommand(const FString& Command, bool bIsPython);
	/** Game thread. The bridge calls this when that handler returns. */
	void EndGameThreadCommand();
	/** Any thread. The caller of the running command was answered without it; no-op when none runs. */
	void MarkGameThreadCommandAbandoned();
	struct FGameThreadCommand
	{
		FString Command;
		double RunningSeconds = 0.0;
		/** Its caller was already answered with `timeout`; the result will be discarded. */
		bool bAbandoned = false;
		bool bIsPython = false;
	};
	/** Any thread. False (Out untouched) when no command handler is running. */
	bool GetGameThreadCommand(FGameThreadCommand& Out);
	/** Any thread. {command, running_for_ms, abandoned, python}; used in status and error results. */
	TSharedRef<FJsonObject> DescribeGameThreadCommand(const FGameThreadCommand& Command);

	// ── Modal dialogs ───────────────────────────────────────────────────────

	/** Any thread. True when the game thread ran a modal-loop iteration within MaxAgeSeconds. */
	bool IsModalDialogBlocking(double MaxAgeSeconds = 0.75);

	/** Any thread. {active, title, text, buttons[], blocked_for_ms}; `active:false` alone when none. */
	TSharedRef<FJsonObject> DescribeModalDialog();

	/**
	 * SERVER thread (never the game thread — it waits for the modal loop to act).
	 * Params: exactly one of `button` (label), `button_index`, `close:true`.
	 * Returns a handler-style result object: `success:false` + error fields on
	 * failure, otherwise {dismissed, title, pressed, modal_dialog}. After acting it
	 * waits (bounded) for the modal loop to settle, so `modal_dialog` describes the
	 * editor AFTER the press: inactive once the dialog's loop has stopped, or the
	 * follow-up / still-open dialog otherwise. `dismissed` is true only when the
	 * dialog that was acted on is gone.
	 */
	TSharedPtr<FJsonObject> DismissModalDialog(const TSharedPtr<FJsonObject>& Params, double TimeoutSeconds = 5.0);

	// ── Editor map ──────────────────────────────────────────────────────────

	/** Package path of the map loaded in the editor ("" when there is none). */
	FString GetEditorMapPackage();

	/**
	 * What an MCP pie_start found and did about the editor's map. Written afresh by
	 * EVERY pie_start (so it can never describe an earlier session), tagged with that
	 * start's session id, and cleared when PIE ends — by pie_stop or by the engine's
	 * EndPIE for a session ended any other way.
	 */
	struct FPieMapRecord
	{
		/** The pie_start session id this record belongs to. */
		FString SessionId;
		/** Editor map loaded when that pie_start was called. */
		FString EditorMapBefore;
		/** The map that pie_start played (equal to EditorMapBefore when it loaded none). */
		FString PlayedMap;
	};
	void RecordPieStartMap(const FPieMapRecord& Record);
	/** False (and Out untouched) when nothing is recorded. */
	bool GetPieStartMap(FPieMapRecord& Out);
	void ClearPieStartMap();

	// ── Deferred captures ───────────────────────────────────────────────────

	/**
	 * Any thread. A capture that writes its file from a later tick (pie_capture_from_pose)
	 * reports here when it REFUSED to write one, so the bridge — which is polling for the
	 * file on the server thread — returns that error instead of waiting out its budget.
	 */
	void ReportCaptureFailure(const FString& FilePath, const FString& Message, const FString& Hint);
	/** Any thread. True (once) when a failure was reported for FilePath. */
	bool ConsumeCaptureFailure(const FString& FilePath, FString& OutMessage, FString& OutHint);
	/**
	 * Any thread. Facts a deferred capture established after its handler returned (the
	 * pose that was actually rendered, what the view was handed back to). Report them
	 * BEFORE writing the file or reporting a failure: the bridge merges them into the
	 * result — or into the error — the moment it sees either. The object must not be
	 * touched by the reporter afterwards.
	 */
	void ReportCaptureDetails(const FString& FilePath, const TSharedPtr<FJsonObject>& Details);
	/** Any thread. The details reported for FilePath (once), or null. */
	TSharedPtr<FJsonObject> ConsumeCaptureDetails(const FString& FilePath);

	// ── PIE start ───────────────────────────────────────────────────────────

	/** Loaded Blueprints in the compile-error state, as [{name, path}]. */
	void CollectErroredBlueprints(TArray<TSharedPtr<FJsonValue>>& OutBlueprints);

	/**
	 * Call immediately before GEditor->RequestPlaySession for an MCP-started
	 * session. The request is serviced by a later engine tick, outside any MCP
	 * command; this arms a one-shot that marks that PIE start as an unattended
	 * script for the duration of the tick that starts it, so the engine skips its
	 * modal "Blueprint Compilation Errors" prompt (PlayLevel.cpp,
	 * ShowBlueprintErrorDialog) and proceeds, as it does for any unattended run.
	 */
	void ArmUnattendedPieStart();
}
