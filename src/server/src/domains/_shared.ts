/**
 * Helpers shared by domain modules.
 *
 * Most tools are a thin, declarative forward: validate args → send them to the
 * bridge under the canonical command name (which, post naming-migration, equals
 * the tool name) → return the envelope. {@link bridgeTool} captures that shape
 * so a domain file reads as a list of operations, not boilerplate.
 *
 * Tools that need to transform args, fan out to multiple commands, or post-
 * process the result define a `handler` directly instead.
 */

import type { z } from "zod";
import type { ToolDef, ToolAnnotations } from "../registry/types.ts";
import type { UnrealConnection } from "../bridge/connection.ts";
import { envelopeError, isRecord, type Envelope } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";

/**
 * Editor-plugin protocol levels (`mcp_status` → `result.protocol`; a plugin binary
 * that predates the field is level 1).
 *
 * The server and the plugin are deployed separately: the server restarts in a
 * second, the plugin only changes when the consuming project rebuilds. A NEW
 * server parameter sent to an OLD plugin binary is simply ignored by it — the
 * silent-drop failure mode all over again, one layer down. A tool whose new
 * parameter changes WHAT HAPPENS (not just what is reported) therefore checks the
 * plugin level first with {@link pluginTooOld} and refuses instead of degrading.
 */
export const PLUGIN_PROTOCOL = {
  /** asset_save all_dirty/dry_run, asset_fixup_redirectors in-package handling. */
  strictSaves: 2,
  /** actor_spawn world:"pie". */
  spawnWorld: 2,
  /** pie_send_keystrokes game_only. */
  gameOnlyKeys: 2,
  /** pie_start fail_on_blueprint_errors (+ suppressed blueprint-errors dialog). */
  pieBlueprintErrors: 2,
  /** editor_python_run session / pre-imported `unreal`. */
  pythonSessions: 2,
  /** bp_inspect graph_guid / node_guid (collapsed + macro graphs). */
  nestedGraphs: 2,
  /** editor_modal_dismiss + mcp_status modal_dialog. */
  modalDialogs: 2,
  /**
   * pie_stop reports the editor-map record of the session it stopped
   * (editor_map_record) — what pie_stop restore_editor_map relies on. A level-2
   * binary keeps one process-wide value that can belong to an earlier session.
   */
  pieMapRecord: 3,
  /** statetree_transition_add index + statetree_transition_move. */
  transitionOrder: 3,
  /**
   * pie_capture_from_pose reads the {x,y,z} / {pitch,yaw,roll} pose this server
   * sends and verifies it against the rendered frame. Every earlier binary parsed
   * the pose with an array-only reader — an object became the ORIGIN, silently —
   * and reported success, so the tool is refused outright below this level.
   */
  renderedPoseCapture: 4,
  /** Per-command wait budget (wire `wait_budget_ms`) + mcp_status game_thread_command. */
  waitBudget: 4,
  /**
   * Line framing on the wire (one JSON object per line, ended by a line feed, both
   * directions; `bridge/framing.ts`). Below this level the plugin parses partial
   * buffers, so the connection refuses the commands that can crash it.
   */
  lineFraming: 5,
  /** navigation_inspect / navigation_project_point / navigation_find_path. */
  navigationQueries: 5,
  /**
   * bp_set_component_property dry_run. Not gated: a binary below this level still
   * lists the command as dry-run-unsupported and refuses it itself.
   */
  componentPropertyDryRun: 5,
  /**
   * Unattended mode: editor_set_unattended, mcp_status / pie_get_state `unattended`,
   * the non-activating PIE window and the CPU-throttle opt-out; pie_capture_from_pose
   * render / width / height / require_ui and the offscreen render path.
   */
  unattended: 6,
  /**
   * mesh_set_collision without `shape` (a trace-flag-only change that keeps the authored
   * simple collision, GAP-113) and its dry_run. Not gated: an older binary answers
   * "Missing required param: shape" / dry_run_unsupported itself, applying nothing.
   */
  meshCollisionTraceOnly: 7,
  /**
   * pie_send_mouse event_type "wheel" + wheel_delta (GAP-114). Not gated: an older binary
   * refuses the event type itself (invalid_argument), sending nothing.
   */
  mouseWheel: 7,
  /**
   * editor_python_run pre-defines mcp_widget_rect(widget) over
   * unreal.MCPPythonLibrary.get_widget_geometry (GAP-115). Not gated: on an older
   * binary the script raises NameError / AttributeError itself.
   */
  widgetGeometry: 8,
  /**
   * pie_start net_mode / num_clients / single_process — a per-session override of the
   * editor's Play settings (GAP-119) — and pie_get_state net_mode / worlds[] /
   * world_targeting. GATED: an older binary ignores the parameters and silently plays
   * whatever the Play settings say (standalone by default).
   */
  pieNetMode: 9,
  /**
   * editor_gpu_sample (start | read | cancel — the per-frame GPU / thread timing sampler and
   * its CSV pass breakdown) and editor_perf_snapshot `last_frame`. GATED: an older binary
   * answers "Unknown command" for editor_gpu_sample; `last_frame` is reporting-only.
   */
  gpuSample: 10,
  /**
   * pie_start window_width / window_height — the size of one session's PIE window (GAP-131).
   * GATED: an older binary ignores the parameters and silently opens the Play settings' size.
   */
  pieWindowSize: 11,
  /**
   * pie_tooltip_read / pie_tooltip_show / pie_tooltip_capture / pie_tooltip_hide — a UMG
   * widget's tooltip in PIE (GAP-132). GATED: an older binary answers "Unknown command".
   */
  pieTooltip: 12,
  /**
   * editor_python_run pre-defines mcp_rename(obj, new_name) over
   * unreal.MCPPythonLibrary.rename_object_checked (GAP-133): a rename that refuses a taken
   * name — also one a deleted actor still holds — instead of the engine's fatal error. Not
   * gated: on an older binary the script raises NameError / AttributeError itself.
   */
  safeRename: 13,
  /**
   * ai_get_awareness component_class — the pawn component to read, matched with IsA.
   * GATED: an older binary ignores the parameter and silently reads whichever component's
   * class name contains "CombatAwareness" (or reports has_awareness:false).
   */
  awarenessComponentClass: 14,
  /**
   * anim_skeletal_mesh_set_skeleton — assign an existing Skeleton to a SkeletalMesh behind a
   * bone-compatibility gate (GAP-135). GATED: an older binary answers "Unknown command".
   */
  skeletalMeshSetSkeleton: 15,
  /**
   * landscape_create_from_heightmap / landscape_delete — author a landscape from a uint16 height
   * grid (ALandscapeProxy::Import) and delete one without arming the bare-landscape
   * ULandscapeSubsystem::Tick crash. GATED: an older binary answers "Unknown command".
   */
  landscapeAuthoring: 16,
  /**
   * pie_send_mouse / pie_send_keystrokes pie_instance — the PIE world to send to (GAP-120, the
   * input tools only); the mouse event is refused when Slate would deliver it to another window.
   * GATED: an older binary ignores the parameter and sends to the first PIE world with a viewport.
   */
  pieInputInstance: 17,
  /**
   * rvt_create / rvt_inspect / rvt_volume_fit / landscape_set_virtual_textures — a
   * RuntimeVirtualTexture asset, its volume and the landscape list that draws into it; and
   * material_add_expression RuntimeVirtualTextureOutput / PixelNormalWS (ungated: an older
   * binary answers "Unknown expression type" itself). GATED: an older binary answers
   * "Unknown command".
   */
  runtimeVirtualTextures: 18,
  /**
   * fab_login_status / fab_remote_library_list / fab_remote_asset_detail / fab_remote_download
   * (+ the fab_remote_job_status poll) — the owner's online Fab library through the engine's Fab
   * plugin and the session the owner signed into. GATED: an older binary answers "Unknown command".
   */
  fabRemote: 19,
} as const;

/**
 * The connected plugin's protocol level, or null when the editor cannot be asked
 * (unreachable). One `mcp_status` round-trip.
 */
export async function pluginProtocolLevel(conn: UnrealConnection): Promise<number | null> {
  const status = await conn.sendCommand("mcp_status", {});
  if (status.status !== "success") return null;
  return isRecord(status.result) && typeof status.result.protocol === "number"
    ? status.result.protocol
    : 1;
}

/**
 * Null when the connected editor plugin is at least `min`; otherwise the
 * `feature_disabled` error to return. Costs one `mcp_status` round-trip (answered
 * on the bridge's network thread — no game-thread work), so call it only on the
 * code path that actually uses the new parameter.
 */
export async function pluginTooOld(
  conn: UnrealConnection,
  min: number,
  what: string,
): Promise<Envelope | null> {
  const status = await conn.sendCommand("mcp_status", {});
  if (status.status !== "success") return null; // unreachable editor: let the real call report it
  const level = isRecord(status.result) && typeof status.result.protocol === "number" ? status.result.protocol : 1;
  if (level >= min) return null;
  return envelopeError(
    `${what} needs a newer editor plugin than the one loaded (plugin protocol ${level}, needs ${min}). ` +
      "Nothing was sent to the editor.",
    {
      code: ErrorCode.FEATURE_DISABLED,
      hint:
        "The MCP server was updated but the editor is still running an older UnrealMCP plugin " +
        "binary, which would silently ignore this parameter. Rebuild the plugin and relaunch " +
        "the editor, or call the tool without the new parameter.",
    },
  );
}

export interface BridgeToolSpec<S extends z.ZodObject<z.ZodRawShape>> {
  name: string;
  domain: string;
  description: string;
  input: S;
  /** Wire command; defaults to `name` (canonical == wire post-migration). */
  command?: string;
  annotations?: ToolAnnotations;
  /** Map validated args → bridge params. Defaults to identity. */
  params?: (args: z.infer<S>) => Record<string, unknown>;
}

/**
 * Build a forwarding tool: validated args → bridge command → envelope.
 *
 * Returns the generic-erased {@link ToolDef} so tools of differing shapes share
 * one `ToolDef[]` (the handler's arg type is contravariant, so a specific shape
 * isn't assignable to the erased array element otherwise). DX inside `params`
 * still gets the precise arg type via `S`.
 */
export function bridgeTool<S extends z.ZodObject<z.ZodRawShape>>(
  spec: BridgeToolSpec<S>,
): ToolDef {
  const command = spec.command ?? spec.name;
  // Transport retry-on-drop is opt-in per tool, from the EXPLICIT annotations:
  // a tool declared both read-only and idempotent can be re-sent safely.
  const idempotent =
    spec.annotations?.readOnlyHint === true && spec.annotations?.idempotentHint === true;
  const def: ToolDef<S> = {
    name: spec.name,
    domain: spec.domain,
    description: spec.description,
    input: spec.input,
    annotations: spec.annotations,
    command,
    handler: (args, ctx) =>
      ctx.conn.sendCommand(
        command,
        spec.params ? spec.params(args) : (args as Record<string, unknown>),
        { idempotent },
      ),
  };
  return def as unknown as ToolDef;
}

/**
 * Erase the generic on a fully-typed, custom-handler tool so it shares a
 * `ToolDef[]` with others. Use for tools that transform results or fan out to
 * multiple bridge commands (anything {@link bridgeTool} can't express).
 */
export function defineTool<S extends z.ZodObject<z.ZodRawShape>>(
  def: ToolDef<S>,
): ToolDef {
  return def as unknown as ToolDef;
}
