/**
 * Domain: editor — editor-process operations: screenshots, console exec,
 * asset-registry refresh, perf snapshot, live-coding/UBT compiles, unified log.
 *
 * Port of the `editor_*` tools in `src/MCP/server.py`. Most forward to the
 * bridge; `editor_build_game_target` and `editor_read_logs` run entirely on the
 * host (subprocess / filesystem) and never touch the bridge — they reproduce
 * the Python helpers (`_resolve_project_root`, `_unified_log_path`,
 * `_read_log_lines`, `_parse_seq`) inline.
 */

import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import type { ToolDef } from "../registry/types.ts";
import { bridgeTool, defineTool, pluginTooOld, PLUGIN_PROTOCOL } from "./_shared.ts";
import { envelopeError } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";
import { acquire as acquireBuildLock, release as releaseBuildLock } from "../build/lock.ts";
import { log } from "../log.ts";

// One-shot frame/memory/GPU snapshot. Read-only; values are instantaneous.
const editorPerfSnapshot = bridgeTool({
  name: "editor_perf_snapshot",
  domain: "editor",
  description:
    "One-shot snapshot of editor frame stats and memory usage. Snapshot, not a " +
    "profile — average_fps / average_frame_ms reflect the engine's running " +
    "averages at the instant of the call. Returns frame stats, memory{}, gpu{} " +
    "{rhi_name, adapter_name, vendor_id, max_shader_platform} and — plugin protocol 10 — " +
    "last_frame {frame_ms, game_thread_ms, render_thread_ms, rhi_thread_ms, gpu_ms, " +
    "draw_calls, primitives, render_resolution{x,y}, resolution_fraction, " +
    "gpu_timestamps_supported, shader_jobs_remaining, pso_precache_requests}: the engine's " +
    "counters for ONE frame (the `stat unit` sources). For a distribution over many frames " +
    "(mean/median/p95) and a GPU pass breakdown use editor_gpu_sample; for an A/B, " +
    "editor_gpu_compare.",
  input: z.object({}),
  annotations: { readOnlyHint: true, idempotentHint: true },
});

// Synchronous asset-registry rescan of a content path. 1:1 params.
const editorContentBrowserRefresh = bridgeTool({
  name: "editor_content_browser_refresh",
  domain: "editor",
  description:
    "Force a synchronous asset-registry rescan of a content path. Useful after " +
    "external filesystem changes (marketplace drop-ins, VCS checkouts) when the " +
    "in-process registry cache is stale. Routes through ScanPathsSynchronous.",
  input: z.object({
    path: z
      .string()
      .default("/Game")
      .describe("Logical content path. Default /Game. Plugin paths like /Engine valid."),
    force_rescan: z
      .boolean()
      .default(true)
      .describe("When true (default), rescans even if previously seen."),
  }),
  annotations: { idempotentHint: true },
});

// Capture an editor window / its viewport. Omit-when-unset params.
const editorWindowScreenshot = bridgeTool({
  name: "editor_window_screenshot",
  domain: "editor",
  description:
    "Capture a PNG of an editor window or its level viewport. Target priority: " +
    "viewport=true (active level viewport) > tab_name (window containing that " +
    "dock tab) > window_title (top-level window, case-insensitive substring) > " +
    "no args (editor root window). Saves to Saved/MCPScreenshots/.",
  input: z.object({
    viewport: z
      .boolean()
      .default(false)
      .describe("True to capture just the active SLevelViewport (3D scene + gizmos)."),
    tab_name: z
      .string()
      .default("")
      .describe('Registered tab id (FName), e.g. "LevelEditor", "OutputLog". Exact, case-sensitive.'),
    window_title: z
      .string()
      .default("")
      .describe("Case-insensitive substring of a top-level SWindow title (undocked windows)."),
  }),
  annotations: { readOnlyHint: true },
  // Matches Python: only forward each arg when set/truthy.
  params: (a) => {
    const p: Record<string, unknown> = {};
    if (a.viewport) p.viewport = true;
    if (a.tab_name) p.tab_name = a.tab_name;
    if (a.window_title) p.window_title = a.window_title;
    return p;
  },
});

// Game-viewport or full-editor screenshot. Omit empty filename/directory.
const editorScreenshot = bridgeTool({
  name: "editor_screenshot",
  domain: "editor",
  description:
    'Take a screenshot. mode="viewport" (default) captures the game viewport only; ' +
    'mode="editor" captures the full editor window (panels, menus, toolbar, viewport). ' +
    "Returns the file path where the image is saved (result.path). " +
    "The bridge forces the editor viewport to render and CONFIRMS the output file exists " +
    "before returning — result.status is \"captured\" on success. If the editor window is " +
    "occluded, minimized, or backgrounded (so it never composites a frame), the capture is " +
    "partial by nature: instead of falsely reporting success it returns a `timeout` error. " +
    "Foreground the editor (and turn off 'Use Less CPU when in Background') for reliable " +
    'capture, or use mode="editor" (synchronous OS-level grab) when the window is visible.',
  input: z.object({
    filename: z
      .string()
      .default("")
      .describe("Optional filename. Default: timestamped MCP_Screenshot_YYYYMMDD_HHMMSS.png"),
    directory: z
      .string()
      .default("")
      .describe("Optional output directory. Default: project Screenshots folder."),
    mode: z
      .string()
      .default("viewport")
      .describe('"viewport" (default, game viewport only) or "editor" (full editor window).'),
  }),
  annotations: { readOnlyHint: true },
  params: (a) => {
    const p: Record<string, unknown> = {};
    if (a.filename) p.filename = a.filename;
    if (a.directory) p.directory = a.directory;
    if (a.mode) p.mode = a.mode;
    return p;
  },
});

// Read the active editor perspective viewport camera pose. The "record my framing"
// half of the capture rig: a human frames a shot in the level viewport, this captures
// it so pie_capture_from_pose can reproduce the exact same view inside the running game.
const editorViewportGetCamera = bridgeTool({
  name: "editor_viewport_get_camera",
  domain: "editor",
  description:
    "Read the active level-editor PERSPECTIVE viewport camera pose: " +
    "{location{x,y,z}, rotation{pitch,yaw,roll}, fov, aspect, ortho, viewport_size{x,y}}. " +
    "Prefers the last-focused viewport (the one you just framed), falling back to the first " +
    "perspective viewport. Use this to RECORD a human-framed shot, then reproduce it inside the " +
    "running game with pie_capture_from_pose (pass the same location/rotation/fov/aspect). " +
    "If result.ortho is true the viewport is orthographic and fov is not meaningful — frame a " +
    "perspective viewport instead.",
  input: z.object({}),
  annotations: { readOnlyHint: true, idempotentHint: true },
});

// Run a console command in the PIE world (if running) or the editor world.
const editorConsoleExec = bridgeTool({
  name: "editor_console_exec",
  domain: "editor",
  description:
    "Execute a console command in the PIE world (if running) or the editor world. " +
    'E.g. "stat fps", "show collision". Returns {command, output, pie_active}. ' +
    "For Python prefer editor_python_run (explicit file/source, separate stdout/stderr, a raised " +
    "exception is an error). The `py` verb still works here and follows the engine's own rule: " +
    '`py "<path>.py" [args]` runs that FILE (invalid_path if it does not exist), anything else after ' +
    "`py` is literal code (`py print(1)`, or `py\\n<multi-line code>`); the result then also carries " +
    "python_ok / python_mode / python_exception, and output holds stdout plus a [stderr] section. " +
    "exit/quit are refused.",
  input: z.object({
    command: z
      .string()
      .describe('Console command string, e.g. "stat fps", "show collision".'),
  }),
});

// Run editor Python — a file on disk or inline source — and get back what it printed
// and whether it raised. The typed replacement for `editor_console_exec("py …")`.
//
// A script runs on the editor's game thread and nothing can interrupt it, so the
// only thing that can be bounded is how long the caller (and the bridge's single
// thread) waits for it — `timeout_ms`.
export const PYTHON_TIMEOUT_DEFAULT_MS = 60_000;
export const PYTHON_TIMEOUT_MIN_MS = 1_000;
export const PYTHON_TIMEOUT_MAX_MS = 600_000;
const editorPythonRun = defineTool({
  name: "editor_python_run",
  domain: "editor",
  description:
    "Run Python inside the editor (the PythonScriptPlugin interpreter) and return its output. " +
    "The `unreal` module is PRE-IMPORTED into the script's globals — `unreal.EditorAssetLibrary…` " +
    "works with no import line (an explicit `import unreal` is still fine). Two helpers are " +
    "pre-defined next to it for reaching the RUNNING GAME: mcp_pie_world() returns the " +
    "authoritative Play-In-Editor world (standalone, or the listen/dedicated server world) or " +
    "None when PIE is not running — unreal.EditorLevelLibrary and " +
    "UnrealEditorSubsystem.get_editor_world() return the EDITOR world, even during PIE; " +
    "mcp_pie_spawn_actor(actor_class, location=None, rotation=None) spawns into that world and " +
    "returns the actor (RuntimeError when PIE is not running). Both are also callable as " +
    "unreal.MCPPythonLibrary.get_pie_world() / .spawn_actor_in_pie_world(cls, loc, rot). " +
    "A third, mcp_widget_rect(widget), returns where a UMG widget was last laid out, read in C++ " +
    "(dict: laid_out, screen {x,y,w,h} desktop px, viewport {x,y,w,h} + viewport_center in PIE " +
    "game-viewport px — the coordinates pie_send_mouse takes — center_in_viewport, note); use it " +
    "instead of widget.get_cached_geometry() + unreal.SlateLibrary, which read zero rects " +
    "(plugin protocol >= 8). " +
    "A fourth, mcp_rename(obj, new_name), renames obj inside its current outer and returns it; " +
    "use it INSTEAD OF obj.rename(new_name): a name that is already taken in the outer — also " +
    "by a DELETED actor, which stays in memory (undo history) until garbage collection — makes " +
    "obj.rename() a FATAL engine error that closes the editor, while mcp_rename raises " +
    "RuntimeError and changes nothing (plugin protocol >= 13). " +
    "Pass EXACTLY ONE of: " +
    "file — a .py file on the editor machine's filesystem (absolute, or relative to the project " +
    "directory); source — inline Python (any number of lines). args become sys.argv[1:]. The " +
    "script runs as __main__ with __file__ set. Every call gets FRESH globals (nothing defined by " +
    "one call is visible to the next) unless you pass session: a name for a persistent namespace " +
    "that later calls with the same name share (variables, imports, functions survive; " +
    "reset_session:true empties it first). Sessions live in the editor process until it exits. " +
    "On success: {ok:true, mode:'file'|'source', stdout, stderr, exception:null}. If the script " +
    "RAISES (including a SyntaxError or a non-zero sys.exit) the call is an ERROR envelope " +
    "(error_code internal, error 'Python raised <Type>: <message>') whose result still carries " +
    "stdout, stderr and exception{type,message,traceback}. A missing file is invalid_path; a " +
    "project without the Python plugin is feature_disabled. Only print()/sys.stdout/sys.stderr " +
    "are captured — unreal.log() goes to the editor log (editor_read_logs). Runs synchronously on " +
    "the editor game thread: keep scripts short and bounded. timeout_ms (default 60000) bounds how " +
    "long the call WAITS, not how long the script runs: when it passes, the call returns an error " +
    "— error_code timeout with result.still_running:true if the script is still executing (it " +
    "cannot be cancelled and its output is lost), or engine_busy with result.command_executed:false " +
    "if the game thread never started it. While a timed-out script is still running every other " +
    "tool answers engine_busy at once (naming it) instead of hanging; mcp_status stays available " +
    "and reports result.python_in_flight / result.game_thread_command until it returns. Do not " +
    "re-run a timed-out script blindly — read back the state it was changing. KNOWN STALL: a script " +
    "that calls unreal.load_asset on an asset not yet in memory WHILE PIE IS RUNNING has been " +
    "observed not to return for over two minutes — load what a script needs before pie_start, or " +
    "stop PIE first. Unrestricted escape hatch for the " +
    "trusted operator (same trust level as editor_console_exec); no dry_run.",
  // "Exactly one of file/source" is enforced by the C++ handler (invalid_argument):
  // the registry needs a plain ZodObject, so no cross-field refine here.
  input: z.object({
    file: z
      .string()
      .min(1)
      .optional()
      .describe("Path of the .py file to run: absolute filesystem path, or relative to the project directory. Not a /Game content path."),
    source: z
      .string()
      .min(1)
      .optional()
      .describe("Inline Python source to run. Mutually exclusive with file."),
    args: z
      .array(z.string())
      .optional()
      .describe("Extra arguments exposed to the script as sys.argv[1:]."),
    session: z
      .string()
      .regex(/^[A-Za-z0-9_.-]{1,64}$/, "1-64 characters: letters, digits, '_', '.', '-'")
      .optional()
      .describe(
        "Name of a persistent namespace. Calls that pass the same name share globals; omit for " +
          "an isolated, fresh namespace (the default).",
      ),
    reset_session: z
      .boolean()
      .optional()
      .describe("With session: discard that namespace's contents before running. Default false."),
    timeout_ms: z
      .number()
      .int()
      .min(PYTHON_TIMEOUT_MIN_MS)
      .max(PYTHON_TIMEOUT_MAX_MS)
      .default(PYTHON_TIMEOUT_DEFAULT_MS)
      .describe(
        "How long to wait for the script, in milliseconds (1000-600000, default 60000). When it " +
          "passes the call returns timeout / engine_busy; a script that already started keeps " +
          "running on the game thread (it cannot be cancelled). Needs plugin protocol 4 — an older " +
          "plugin still returns at this point but keeps its bridge busy until the script ends.",
      ),
  }),
  command: "editor_python_run",
  handler: async (a, ctx) => {
    const p: Record<string, unknown> = {};
    if (a.file !== undefined) p.file = a.file;
    if (a.source !== undefined) p.source = a.source;
    if (a.args && a.args.length > 0) p.args = a.args;
    if (a.session !== undefined) {
      // An older plugin ignores `session` and would run with throwaway globals.
      const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.pythonSessions, "editor_python_run session");
      if (tooOld) return tooOld;
      p.session = a.session;
      if (a.reset_session) p.reset_session = true;
    }
    // timeout_ms is transport metadata (the bridge's wait budget), not a handler
    // parameter: it travels as the wire's top-level wait_budget_ms.
    return ctx.conn.sendCommand("editor_python_run", p, { waitBudgetMs: a.timeout_ms });
  },
});

// Close an engine modal dialog that is blocking the editor's game thread.
// Answered on the plugin's network thread and acted on from inside the dialog's own
// modal loop — it works precisely when nothing else does.
const editorModalDismiss = defineTool({
  name: "editor_modal_dismiss",
  domain: "editor",
  description:
    "Dismiss an engine MODAL dialog that is blocking the editor (e.g. 'Blueprint Compilation " +
    "Errors', a save prompt, a message box). While such a dialog is up the game thread is parked " +
    "in its modal loop: every other tool fails with error_code engine_modal_dialog (carrying the " +
    "dialog's title, text and buttons) and mcp_status reports it under result.modal_dialog " +
    "{active, title, text, buttons[], blocked_for_ms}. Pass EXACTLY ONE of: button — the label " +
    "of the button to press (case-insensitive, e.g. \"Cancel\"); button_index — its 0-based " +
    "position in modal_dialog.buttons; close:true — close the window like its X (the dialog's " +
    "cancel/default outcome). Returns {dismissed, title, pressed, followup_dialog, modal_dialog}. " +
    "The reply is sent only after the press has been PROCESSED (bounded wait, ~0.2 s typical, " +
    "1.5 s max): modal_dialog is the state AFTER it — {active:false} once the dialog is gone, " +
    "or the dialog now blocking (followup_dialog:true when it is a different one). dismissed is " +
    "true only when the dialog you acted on is gone; a button that leaves its dialog open gives " +
    "dismissed:false with a message. With no " +
    "dialog up it returns dismissed:false. Choosing a button is a decision with consequences " +
    "(\"Play in Editor\" on the Blueprint-errors dialog starts PIE with broken Blueprints) — read " +
    "the text first. Works while the editor is blocked; no dry_run.",
  input: z.object({
    button: z.string().min(1).optional().describe('Label of the button to press, e.g. "Cancel" (case-insensitive).'),
    button_index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("0-based index into mcp_status result.modal_dialog.buttons."),
    close: z.boolean().optional().describe("true = close the dialog window (same as its X / cancel)."),
  }),
  command: "editor_modal_dismiss",
  handler: async (a, ctx) => {
    const chosen = [a.button !== undefined, a.button_index !== undefined, a.close === true].filter(Boolean).length;
    if (chosen !== 1) {
      return envelopeError("editor_modal_dismiss: pass exactly one of button, button_index, close:true", {
        code: ErrorCode.INVALID_ARGUMENT,
        hint: "mcp_status result.modal_dialog lists the dialog's title, text and buttons.",
      });
    }
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.modalDialogs, "editor_modal_dismiss");
    if (tooOld) return tooOld;
    const p: Record<string, unknown> = {};
    if (a.button !== undefined) p.button = a.button;
    if (a.button_index !== undefined) p.button_index = a.button_index;
    if (a.close) p.close = true;
    return ctx.conn.sendCommand("editor_modal_dismiss", p);
  },
});

// Unattended mode (USAGE §1.15): an editor verification pass that runs while the owner
// keeps working — the editor minimized or on another virtual desktop. Session switch;
// the env var UNREAL_MCP_UNATTENDED=1 / the -MCPUnattended switch set it at launch.
const editorSetUnattended = defineTool({
  name: "editor_set_unattended",
  domain: "editor",
  description:
    "Turn UNATTENDED MODE on or off for this editor session (it can also be on from launch: " +
    "environment variable UNREAL_MCP_UNATTENDED=1 or the editor switch -MCPUnattended). While on: " +
    "(1) the editor never drops to its 3-frames-per-second background throttle — not when another " +
    "application is in front, not when every editor window is minimized (a PIE session started by " +
    "pie_start is unthrottled whether or not the mode is on); (2) pie_start creates the PIE window " +
    "itself, shown WITHOUT activation, not focused, at the bottom of the z-order (single-client " +
    "sessions; several PIE clients keep the engine's windows — pie_start reports pie_window); " +
    "(3) harness code never brings a window to the front. Captures work with the PIE window " +
    "minimized or on another virtual desktop through pie_capture_from_pose render:\"auto\" " +
    "(offscreen, no Slate/UMG layer). Does not change any editor setting on disk. Returns " +
    "{enabled, previous, changed, unattended{enabled, source, throttle{…}, frame_rate{…}}}; " +
    "mcp_status and pie_get_state report the same unattended block. No dry_run (it changes " +
    "only this session's behaviour). Needs plugin protocol 6.",
  input: z.object({
    enabled: z.boolean().describe("true = unattended mode on for this editor session; false = off."),
  }),
  command: "editor_set_unattended",
  annotations: { idempotentHint: true },
  handler: async (a, ctx) => {
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.unattended, "editor_set_unattended");
    if (tooOld) return tooOld;
    return ctx.conn.sendCommand("editor_set_unattended", { enabled: a.enabled });
  },
});

const editorBuildReflectionCaptures = bridgeTool({
  name: "editor_build_reflection_captures",
  domain: "editor",
  description:
    "Bake every reflection-capture cubemap into the CURRENT level's build data — the " +
    "headless equivalent of Build > Build Reflection Captures. Fixes the editor-vs-PIE " +
    "divergence where a reflective scene (e.g. a glossy floor) looks correct in the editor " +
    "viewport (which renders a transient live re-capture) but washed-out grey in PIE / cooked " +
    "builds (which read the SERIALIZED MapBuildData). A stale bake shows the on-screen " +
    "'REFLECTION CAPTURES NEED TO BE REBUILT' warning. Run this after authoring or editing " +
    "reflective materials/geometry, then re-check in PIE. Blocked during PIE; no dry_run.",
  input: z.object({
    save: z
      .boolean()
      .optional()
      .describe(
        "Persist the dirtied MapBuildData (+ map) to disk so PIE/cooked builds pick up the " +
          "bake. Default true.",
      ),
  }),
});

/** Host-project root for project-coupled helpers (unified log, UBT builds). */
function resolveProjectRoot(): string | undefined {
  return process.env.UNREAL_PROJECT_ROOT || undefined;
}

// Live Coding hot-patch. Custom handler reproduces the worktree-mode guard.
const editorLiveCodingCompile = defineTool({
  name: "editor_live_coding_compile",
  domain: "editor",
  description:
    "Trigger a Live Coding compile (Ctrl+Alt+F11): recompiles C++ and hot-patches " +
    "it into the running editor. Returns the final compile result " +
    "(success/no-changes/failure) when done or after a 600s timeout. The compile " +
    "runs on the editor game thread; the bridge stays responsive throughout, so " +
    "mcp_status keeps answering (result.live_coding_in_progress=true) and a " +
    "concurrent caller can tell 'compiling' from 'crashed' (GAP-060). NOT available " +
    "in isolated/worktree mode (UNREAL_MCP_ISOLATED set) — use editor_build_game_target there.",
  input: z.object({}),
  handler: (_args, ctx) => {
    // UNREAL_MCP_ISOLATED marks isolated/worktree mode — Live Coding
    // patches the running editor (built from the main project's Source/), so a
    // worktree's changes would not be compiled.
    if (process.env.UNREAL_MCP_ISOLATED) {
      return {
        success: false,
        message:
          "live_coding_compile is NOT available in isolated/worktree mode. " +
          "Live Coding hot-patches the running editor which uses the main " +
          "project's Source/ — your changes are in an isolated worktree and " +
          "would not be compiled. Use editor_build_game_target() instead, which runs " +
          "a full UBT build against your worktree's files.",
      };
    }
    return ctx.conn.sendCommand("editor_live_coding_compile", {});
  },
});

/** Outcome of one {@link runBuild}: exit status + captured output, or why it failed. */
interface BuildRun {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Spawn failure, timeout or output overflow; the build result is not usable. */
  error?: string;
  timedOut?: boolean;
}

/**
 * Run `cmd` through the shell WITHOUT blocking the server's JS thread (the server
 * keeps answering MCP calls, /status and /build/* while UBT runs). Keeps the limits
 * the former spawnSync call had: the child is killed past `timeoutMs`, or when
 * either stream exceeds `maxBuffer` bytes.
 */
function runBuild(cmd: string, timeoutMs: number, maxBuffer: number): Promise<BuildRun> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let failure: string | undefined;
    let timedOut = false;
    let settled = false;
    const finish = (r: BuildRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };

    const child = spawn(cmd, { shell: true, windowsHide: true });
    const timer = setTimeout(() => {
      timedOut = true;
      failure = `Build exceeded ${timeoutMs} ms`;
      child.kill("SIGTERM");
    }, timeoutMs);

    const overflow = (stream: string) => {
      if (failure) return;
      failure = `Build ${stream} exceeded ${maxBuffer} bytes`;
      child.kill("SIGTERM");
    };
    child.stdout?.on("data", (c: Buffer) => {
      outBytes += c.length;
      if (outBytes > maxBuffer) return overflow("stdout");
      out.push(c);
    });
    child.stderr?.on("data", (c: Buffer) => {
      errBytes += c.length;
      if (errBytes > maxBuffer) return overflow("stderr");
      err.push(c);
    });
    child.on("error", (e) =>
      finish({ status: null, stdout: "", stderr: "", error: e.message }),
    );
    child.on("close", (code) =>
      finish({
        status: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        error: failure,
        timedOut,
      }),
    );
  });
}

// Standalone UBT build of the host project's Game target. Runs on the host,
// not the bridge.
const editorBuildGameTarget = defineTool({
  name: "editor_build_game_target",
  domain: "editor",
  description:
    "Run a full UBT build of the host project's Game target (NOT Editor). Standalone " +
    "offline build — does not need the editor running. Project resolution: project_root " +
    "arg, else UNREAL_PROJECT_ROOT. Engine via UNREAL_ENGINE_ROOT. Takes the shared build " +
    "lock for the build's duration (the same lock the build scripts use; build_status shows " +
    "it) and refuses with engine_busy + build_in_progress:true while another build holds it. " +
    "Passes -NoUBA unless use_uba is true, like scripts/build-editor.ps1.",
  input: z.object({
    project_root: z
      .string()
      .default("")
      .describe("Optional override for the project root. Pass the worktree path in isolated mode."),
    target: z
      .string()
      .default("")
      .describe("Optional UBT target name override (defaults to the .uproject stem)."),
    use_uba: z
      .boolean()
      .default(false)
      .describe(
        "Opt in to Unreal Build Accelerator. Default false appends -NoUBA, the same default " +
          "as scripts/build-editor.ps1 (-UseUBA there).",
      ),
  }),
  handler: async (args) => {
    let candidate = args.project_root.trim();
    // Reject Unix-only paths (e.g. "/workspace" from a container) when the
    // build host is Windows — the build runs on the host and needs a host
    // path. On a POSIX host, "/..." is a native path and passes through.
    if (
      process.platform === "win32" &&
      candidate &&
      candidate.startsWith("/") &&
      !candidate.startsWith("/c/") &&
      !candidate.startsWith("/C/")
    ) {
      log.warn(
        `build_game_target: ignoring non-Windows path '${candidate}', using env-resolved root`,
      );
      candidate = "";
    }
    const root = candidate || resolveProjectRoot();
    if (!root) {
      return {
        success: false,
        error: "No project root configured.",
        error_code: "invalid_argument",
        error_hint:
          "Pass project_root, or set UNREAL_PROJECT_ROOT to the host UE project root " +
          "(the directory containing the .uproject). The host launcher script normally exports it.",
      };
    }

    let uprojects: string[];
    try {
      uprojects = readdirSync(root)
        .filter((f) => f.toLowerCase().endsWith(".uproject"))
        .map((f) => join(root, f));
    } catch {
      uprojects = [];
    }
    if (uprojects.length !== 1) {
      return {
        success: false,
        error: `Expected exactly one .uproject in '${root}', found ${uprojects.length}.`,
        error_code: "invalid_argument",
        error_hint:
          "Point project_root / UNREAL_PROJECT_ROOT at the directory that contains the " +
          "host project's single .uproject file.",
      };
    }
    const uprojectWin = uprojects[0]!.replace(/\//g, "\\");
    const targetName =
      args.target.trim() || basename(uprojectWin).replace(/\.uproject$/i, "");

    const engineRoot = process.env.UNREAL_ENGINE_ROOT || "";
    const ubtBat = engineRoot
      ? join(engineRoot, "Engine", "Build", "BatchFiles", "Build.bat")
      : "";
    const ubtBatExists = (() => {
      try {
        return !!ubtBat && statSync(ubtBat).isFile();
      } catch {
        return false;
      }
    })();
    if (!ubtBatExists) {
      return {
        success: false,
        error:
          "Unreal engine not located (UNREAL_ENGINE_ROOT unset or has no Engine/Build/BatchFiles/Build.bat).",
        error_code: "invalid_argument",
        error_hint:
          "Set UNREAL_ENGINE_ROOT to the engine install root used by this project " +
          "(the directory containing Engine/). The host launcher script normally exports it.",
      };
    }
    // -NoUBA unless opted in: the same default and opt-in as scripts/build-editor.ps1
    // (its -UseUBA switch).
    const cmd =
      `"${ubtBat}" ${targetName} Win64 Development "${uprojectWin}" -waitmutex` +
      (args.use_uba ? "" : " -NoUBA");

    // The shared build lock (src/build/lock.ts), held by this server process for the
    // build's duration — the same lock the build scripts take over /build/acquire, so
    // a script build and a tool build take turns and build_status attributes this one.
    // `fresh: false` means the holder is this server already (another
    // editor_build_game_target call is running): refused too, never run side by side.
    const lockTarget = `${targetName} Win64 Development`;
    const lock = acquireBuildLock({
      pid: process.pid,
      target: lockTarget,
      label: `editor_build_game_target:${targetName}`,
    });
    if (lock.outcome !== "acquired" || !lock.fresh) {
      const h = lock.build;
      return {
        success: false,
        build_in_progress: true,
        holder: h,
        error:
          `Another C++ build is in progress: ${h.label} (pid ${h.pid}` +
          `${h.target ? `, target ${h.target}` : ""}), started ` +
          `${Math.round(h.held_ms / 1000)}s ago. Nothing was started.`,
        error_code: ErrorCode.ENGINE_BUSY,
        error_hint:
          "Poll build_status until build.in_progress is false, then retry. Builds take turns " +
          "on one machine (the build lock); the holder's details are in `holder`.",
      };
    }

    log.info(`build_game_target: building ${targetName} against ${uprojectWin}`);

    let result: BuildRun;
    try {
      result = await runBuild(cmd, 600_000, 64 * 1024 * 1024);
    } finally {
      releaseBuildLock({ buildId: lock.build.build_id });
    }

    if (result.error) {
      if (result.timedOut) {
        return { success: false, message: "Build timed out after 10 minutes" };
      }
      log.error(`build_game_target error: ${result.error}`);
      return { success: false, message: result.error };
    }

    // Trim output to last 200 lines to avoid flooding context.
    const stdoutLines = (result.stdout ?? "").trim().split(/\r?\n/);
    const stdoutTail =
      stdoutLines.length > 200
        ? ["... (truncated)", ...stdoutLines.slice(-200)].join("\n")
        : (result.stdout ?? "").trim();

    if (result.status === 0) {
      return {
        success: true,
        message: "Build succeeded (Game target)",
        output: stdoutTail,
      };
    }
    return {
      success: false,
      message: `Build FAILED (exit ${result.status})`,
      output: stdoutTail,
      stderr: result.stderr ? (result.stderr as string).trim().slice(-2000) : "",
    };
  },
});

/** Path to the host project's MCP_Unified.log, or undefined if no root. */
function unifiedLogPath(): string | undefined {
  const root = resolveProjectRoot();
  if (!root) return undefined;
  return join(root, "Saved", "Logs", "MCP_Unified.log");
}

/** Read all lines (keeping no trailing newline split) — empty if missing. */
function readLogLines(path: string): string[] {
  try {
    const text = readFileSync(path, "utf8");
    // Mirror Python readlines(): split keeping line content; drop a trailing
    // empty element from a final newline so counts match.
    const parts = text.split(/(?<=\n)/);
    if (parts.length && parts[parts.length - 1] === "") parts.pop();
    return parts;
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return [];
    log.error(`read_logs: failed to read ${path}: ${err.message}`);
    return [];
  }
}

/** Extract sequence number from a log line like "[42] 2026-...". */
function parseSeq(line: string): number | undefined {
  if (line.startsWith("[")) {
    const end = line.indexOf("]");
    if (end > 1) {
      const n = Number.parseInt(line.slice(1, end), 10);
      if (Number.isFinite(n) && /^\d+$/.test(line.slice(1, end).trim())) return n;
    }
  }
  return undefined;
}

/** Extract (SOURCE, Category) from a line's "[SOURCE:Category]" tag. */
function parseSourceAndCategory(line: string): [string, string] {
  let scanFrom = 0;
  if (line.startsWith("[")) {
    const seqEnd = line.indexOf("]");
    if (seqEnd > 0) scanFrom = seqEnd + 1;
  }
  const bracket = line.indexOf("[", scanFrom);
  if (bracket < 0) return ["", ""];
  const end = line.indexOf("]", bracket + 1);
  if (end <= bracket) return ["", ""];
  const inner = line.slice(bracket + 1, end);
  const colon = inner.indexOf(":");
  if (colon <= 0) return [inner.trim(), ""];
  return [inner.slice(0, colon).trim(), inner.slice(colon + 1).trim()];
}

// Read the unified MCP log. Runs on the host (filesystem), not the bridge.
const editorReadLogs = defineTool({
  name: "editor_read_logs",
  domain: "editor",
  description:
    "Read the unified MCP log — a single pane into the editor (every UE_LOG, PIE " +
    "event, compile result, MCP command, tagged [SOURCE:Category]). Filters: sources " +
    "(SOURCE half), category (Category half), grep. Pagination (in order): since_seq>0 " +
    "(cursor), offset>=0 (random access), else tail. Returns lines, total_lines, returned, cursor, file.",
  input: z.object({
    tail: z
      .number()
      .int()
      .default(500)
      .describe("Number of lines from the end of the file (default mode)."),
    offset: z
      .number()
      .int()
      .default(-1)
      .describe("0-based line offset for pagination. -1 means use tail mode."),
    limit: z
      .number()
      .int()
      .default(500)
      .describe("Max lines when using offset mode (default 500, max 5000)."),
    since_seq: z
      .number()
      .int()
      .default(0)
      .describe("Return lines with sequence > this value (opaque cursor). 0 disables."),
    sources: z
      .string()
      .default("")
      .describe('Comma-separated SOURCE filter (e.g. "PIE,LIVECODING").'),
    category: z
      .string()
      .default("")
      .describe('Comma-separated UE log-category filter (e.g. "LogTemp,LogBlueprint"), substring, case-insensitive.'),
    grep: z
      .string()
      .default("")
      .describe("Only return lines containing this substring (case-insensitive)."),
  }),
  annotations: { readOnlyHint: true },
  handler: (args) => {
    const logPath = unifiedLogPath();
    if (!logPath) {
      return {
        success: false,
        error: "No project root configured — cannot locate MCP_Unified.log.",
        error_code: "invalid_argument",
        error_hint:
          "Set UNREAL_PROJECT_ROOT to the host UE project root (the directory " +
          "containing Saved/Logs/). The host launcher script normally exports it.",
      };
    }
    let lines = readLogLines(logPath);
    const total = lines.length;

    // --- Apply source filter ---
    if (args.sources.trim()) {
      const allowed = new Set(
        args.sources
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter((s) => s),
      );
      if (allowed.size) {
        lines = lines.filter((line) => {
          const [src] = parseSourceAndCategory(line);
          return allowed.has(src.toUpperCase());
        });
      }
    }

    // --- Apply category filter (distinct from sources) ---
    if (args.category.trim()) {
      const catTerms = args.category
        .split(",")
        .map((c) => c.trim().toLowerCase())
        .filter((c) => c);
      if (catTerms.length) {
        lines = lines.filter((line) => {
          const [, cat] = parseSourceAndCategory(line);
          const catLower = cat.toLowerCase();
          return catTerms.some((term) => catLower.includes(term));
        });
      }
    }

    // --- Apply grep filter ---
    if (args.grep.trim()) {
      const grepLower = args.grep.trim().toLowerCase();
      lines = lines.filter((l) => l.toLowerCase().includes(grepLower));
    }

    // --- Pagination ---
    const limit = Math.min(Math.max(args.limit, 1), 5000);
    const tail = Math.min(Math.max(args.tail, 1), 5000);

    let resultLines: string[];
    if (args.since_seq > 0) {
      // Mode 1: cursor-based — all lines with seq > since_seq.
      resultLines = lines.filter((line) => {
        const seq = parseSeq(line);
        return seq !== undefined && seq > args.since_seq;
      });
      if (resultLines.length > 5000) resultLines = resultLines.slice(-5000);
    } else if (args.offset >= 0) {
      // Mode 2: offset-based pagination.
      resultLines = lines.slice(args.offset, args.offset + limit);
    } else {
      // Mode 3: tail (default).
      resultLines = tail < lines.length ? lines.slice(-tail) : lines;
    }

    // --- Extract cursor (highest sequence in batch) ---
    let cursor = 0;
    for (let i = resultLines.length - 1; i >= 0; i--) {
      const seq = parseSeq(resultLines[i]!);
      if (seq !== undefined) {
        cursor = seq;
        break;
      }
    }

    // Strip trailing newlines from each line.
    resultLines = resultLines.map((l) => l.replace(/[\n\r]+$/, ""));

    return {
      lines: resultLines,
      total_lines: total,
      returned: resultLines.length,
      cursor,
      file: logPath,
    };
  },
});

export const editorTools: ToolDef[] = [
  editorPerfSnapshot,
  editorContentBrowserRefresh,
  editorWindowScreenshot,
  editorScreenshot,
  editorViewportGetCamera,
  editorConsoleExec,
  editorPythonRun,
  editorModalDismiss,
  editorSetUnattended,
  editorBuildReflectionCaptures,
  editorLiveCodingCompile,
  editorBuildGameTarget,
  editorReadLogs,
];
