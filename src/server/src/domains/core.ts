/**
 * Domain: core — protocol primitives that aren't domain operations.
 *
 * `mcp_status` is the boot-gate readiness probe; the bridge answers it on its
 * network thread without touching the game thread. Exempt from the canonical
 * `<domain>_<verb>` rule (see scripts/lint-canonical-names.ts EXEMPT set).
 */

import { z } from "zod";
import type { ToolDef } from "../registry/types.ts";
import { bridgeTool } from "./_shared.ts";

const mcpStatus = bridgeTool({
  name: "mcp_status",
  domain: "core",
  description:
    "Editor readiness/liveness probe. result.ready === true once the editor is " +
    "interactive and safe to drive. Answered even mid-boot, and even while the " +
    "editor's game thread is blocked. Also reports pie_active, " +
    "live_coding_in_progress, editor_map (package path of the map loaded in the " +
    "editor), protocol (plugin feature level), pid, and modal_dialog {active, title, " +
    "text, buttons[], blocked_for_ms} — active:true means an engine modal dialog is " +
    "blocking every other tool until it is closed (editor_modal_dismiss). " +
    "game_thread_command is null, or {command, running_for_ms, abandoned, python} for the " +
    "command the game thread is running right now; abandoned:true means its caller was " +
    "already answered with a timeout and every other tool is refused with engine_busy " +
    "until it returns. python_in_flight is true while that command is editor Python " +
    "(editor_python_run or a `py` console command). Both need plugin protocol 4. " +
    "Plugin protocol 6+: unattended {enabled, source (env | command_line | tool | off), " +
    "throttle {throttled — the editor is at its 3 fps background rate right now, " +
    "harness_override_active, override_reason (unattended_mode | pie_started_by_harness), " +
    "engine_would_throttle — what the engine would do without the harness, " +
    "setting_throttle_cpu_when_not_foreground, app_foreground, app_has_focus, " +
    "all_windows_minimized}, frame_rate {fps, avg_frame_ms, max_frame_ms, frames, " +
    "window_seconds, pie_active, sampled_ms_ago} measured over the last 2 s} — sampled once " +
    "per frame on the game thread, so it is the last frame's state (see editor_set_unattended).",
  input: z.object({}),
  annotations: { readOnlyHint: true, idempotentHint: true },
});

export const coreTools: ToolDef[] = [mcpStatus];
