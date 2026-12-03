#pragma once

#include "CoreMinimal.h"
#include "Json.h"

class SWindow;
class ULevelEditorPlaySettings;

/**
 * UNATTENDED MODE — an editor verification pass that runs while the owner keeps working:
 * the editor minimized or on another virtual desktop, never brought to the front.
 *
 * Enabled by (first match wins at startup; the tool can change it at any time):
 *   - the environment variable UNREAL_MCP_UNATTENDED=1 (also "true"/"yes"/"on"),
 *   - the editor command-line switch -MCPUnattended,
 *   - the tool editor_set_unattended {enabled}.
 *
 * What it changes (and what it does not):
 *   1. CPU THROTTLE. The editor drops to 3 frames per second when it is not the
 *      foreground application and "Use Less CPU when in Background"
 *      (UEditorPerformanceSettings::bThrottleCPUWhenNotForeground) is on — and ALSO,
 *      whatever that setting says, when every editor window is minimized
 *      (UEditorEngine::ShouldThrottleCPUUsage, EditorEngine.cpp:5014-5074;
 *      UEditorEngine::GetMaxTickRate returns 3.0, :2560). This module registers one
 *      UEditorEngine::ShouldDisableCPUThrottlingDelegates entry (the engine's own
 *      opt-out, consulted first in ShouldThrottleCPUUsage) that returns true while
 *      unattended mode is on OR a PIE session started by pie_start is running. No
 *      user setting is written, so nothing has to be restored.
 *   2. PIE WINDOW. pie_start creates the PIE window itself (FRequestPlaySessionParams::
 *      CustomPIEWindow, PlayLevel.cpp:3324): shown WITHOUT activation
 *      (EWindowActivationPolicy::Never → SW_SHOWNOACTIVATE, WindowsWindow.cpp:710-729),
 *      not focused when first shown, and sent to the bottom of the z-order. The engine's
 *      own PIE window is added with activation and BringToFront (PlayLevel.cpp:3349-3404).
 *   3. FOCUS. Harness code that would bring a window forward (the streaming toggle)
 *      skips it; the launch script refuses -Focus.
 *   Not changed: the engine's first show of the editor's main window at launch, and
 *   Slate-level keyboard focus inside the editor (SetUserFocus moves focus between
 *   widgets; it never activates an OS window).
 *
 * The per-frame snapshot (throttle state + measured frame rate) is taken on the game
 * thread and read from any thread, so mcp_status can report it from the bridge's
 * network thread.
 */
namespace MCPUnattended
{
	/** Game thread. Reads env / command line (once), registers the throttle opt-out and the frame sampler. Idempotent. */
	void Startup(bool bEditorInteractive);
	void Shutdown();

	/** Any thread. */
	bool IsEnabled();

	/** Game thread. `Source` is reported as `unattended.source` ("env", "command_line", "tool"). */
	void SetEnabled(bool bEnabled, const FString& Source);

	/** Game thread. Call right before GEditor->RequestPlaySession for a pie_start session. */
	void NoteHarnessPieRequested();

	/** Any thread. Adds `unattended` {enabled, source, throttle{…}, frame_rate{…}} to a status result. */
	void AppendStatus(const TSharedRef<FJsonObject>& Result);

	/** Any thread. The same object AppendStatus adds. */
	TSharedRef<FJsonObject> DescribeStatus();

	/**
	 * Game thread. The PIE window for an unattended pie_start: added to Slate and shown
	 * without activation, not focused, at the bottom of the z-order, at the Play
	 * settings' new-window size. Null (OutNote says why) when the session must use the
	 * engine's own window — several PIE instances share one CustomPIEWindow, so a
	 * multi-client session keeps the engine default.
	 */
	TSharedPtr<SWindow> CreateNonActivatingPieWindow(FString& OutNote);

	/** The same for a session whose client count is not the Play settings' (pie_start num_clients, MCPPieNetMode.h). */
	TSharedPtr<SWindow> CreateNonActivatingPieWindowForClients(int32 NumClients, FString& OutNote);

	/**
	 * The same, sized from the SESSION's Play settings (FRequestPlaySessionParams::EditorPlaySettings —
	 * pie_start window_width / window_height, MCPPieWindowSize.h); null SessionSettings = the CDO.
	 */
	TSharedPtr<SWindow> CreateNonActivatingPieWindowForSession(const ULevelEditorPlaySettings* SessionSettings, int32 NumClients, FString& OutNote);

	/**
	 * Game thread. Which window a pie_start made now will get: "level_viewport",
	 * "harness_non_activating" (unattended, one client), "engine_default_multi_client"
	 * (unattended, several clients) or "engine_default".
	 */
	FString PlannedPieWindow(bool bInLevelViewport);

	/** The same for a session whose client count is not the Play settings'. */
	FString PlannedPieWindowForClients(bool bInLevelViewport, int32 NumClients);

	/**
	 * Game thread. {exists, created_by_harness, minimized, cloaked, foreground, client_size, viewport_size,
	 * os_client_size} of the PIE game viewport's window: client_size = Slate client area (the Play settings'
	 * / pie_start's window size), viewport_size = rendered pixels, os_client_size = Win32 client rect (the
	 * whole window: UE draws its own border and title bar). Meanings and engine references in the .cpp.
	 */
	TSharedRef<FJsonObject> DescribePieWindow();

	/** Game thread. The PIE window is minimized (IsIconic) or cloaked (another virtual desktop / DWM-cloaked). */
	bool IsPieWindowMinimized();
	bool IsPieWindowCloaked();

	/**
	 * Game thread. Last game-viewport size of at least MinSide x MinSide seen while PIE
	 * ran (tracked through FViewport::ViewportResizedEvent), or ZeroValue.
	 */
	FIntPoint GetLastUsablePieViewportSize();

	/** editor_set_unattended {enabled} — game thread. */
	TSharedPtr<FJsonObject> HandleSetUnattended(const TSharedPtr<FJsonObject>& Params);
}
