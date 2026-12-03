/**
 * Domain: pie — UMG widget tooltips in a running PIE session (GAP-132, docs/USAGE.md §2.18
 * "Tooltips"). C++: Public/Commands/MCPPieTooltip.h (design and engine references) and
 * Private/Commands/MCPPieTooltip{,_Read,_Hold,_Capture}.cpp.
 *
 * Why these exist: Slate picks the tooltip to show every frame from the REAL OS cursor
 * (FSlateUser::UpdateTooltip), and only while the editor is the active application or that
 * cursor is over a Slate window. pie_send_mouse moves no real cursor, so a synthetic hover
 * never raises a tooltip, and no screenshot tool includes the tooltip window (it is a separate
 * top-level window). So:
 *   pie_tooltip_read    — the tooltip's text / kind as UMG and Slate hold it, plus the tooltip a
 *                          cursor resting on the widget would get (read-only);
 *   pie_tooltip_show    — the widget's own tooltip put up through the engine's spawn path and
 *                          held for duration_ms;
 *   pie_tooltip_capture — PNG of the PIE viewport with the tooltip window composited in;
 *   pie_tooltip_hide    — ends the hold.
 *
 * All four need plugin protocol 12 — an older binary answers "Unknown command", so they are
 * refused here first (feature_disabled, nothing sent). None is PIE-blocked (they only work in
 * PIE). show / hide change editor state and have no dry run (both dry-run blocklists).
 */

import { z } from "zod";
import type { ToolAnnotations, ToolDef } from "../registry/types.ts";
import { envelopeError } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";
import { PLUGIN_PROTOCOL, defineTool, pluginTooOld } from "./_shared.ts";

/** Bounds of pie_tooltip_show duration_ms — mirrored in MCPPieTooltip_Hold.cpp. */
export const TOOLTIP_DURATION_MS = { default: 8000, min: 250, max: 60000 } as const;

const TARGET_RULE =
  "Name the widget with EXACTLY ONE of widget_name (its UMG object name, case-insensitive — the " +
  "name ConstructWidget or the designer gave it) or widget_path (its chain of widget names, " +
  "outermost first, '/'-separated, crossing UserWidget boundaries; any trailing part is enough, " +
  "e.g. \"TabBar/Btn_Save\"). Only widgets in a PIE world that have been displayed (have a Slate " +
  "widget) match unless include_unconstructed is true. Several matches → ambiguous_target with " +
  "candidates[] {index, path, class, chain_visible, laid_out}: pass a longer widget_path or index. " +
  "No match → node_not_found. PIE not running → not_in_pie.";

const targetShape = {
  widget_name: z.string().optional().describe("UMG object name of the widget (exact apart from case)."),
  widget_path: z
    .string()
    .optional()
    .describe("Widget names outermost first, '/'-separated; any trailing part of the full path matches."),
  index: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("0-based pick among several matches (order of ambiguous_target's candidates[], sorted by path)."),
  include_unconstructed: z
    .boolean()
    .optional()
    .describe("Also match widgets that were never displayed (no Slate widget). Default false."),
};

type TargetArgs = {
  widget_name?: string;
  widget_path?: string;
  index?: number;
  include_unconstructed?: boolean;
};

/** Exactly one of widget_name / widget_path, non-empty — else the error to return. */
export function checkTarget(a: TargetArgs): ReturnType<typeof envelopeError> | null {
  const hasName = typeof a.widget_name === "string" && a.widget_name.trim() !== "";
  const hasPath = typeof a.widget_path === "string" && a.widget_path.split("/").some((s) => s.trim() !== "");
  if (hasName === hasPath) {
    return envelopeError("Pass exactly one of 'widget_name' or 'widget_path'. Nothing was sent to the editor.", {
      code: ErrorCode.INVALID_ARGUMENT,
      hint: 'widget_name is the UMG object name ("Btn_Save"); widget_path is its chain of names ("TabBar/Btn_Save").',
    });
  }
  return null;
}

function targetParams(a: TargetArgs): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  if (a.widget_name !== undefined && a.widget_name.trim() !== "") p.widget_name = a.widget_name.trim();
  if (a.widget_path !== undefined && a.widget_path.trim() !== "") p.widget_path = a.widget_path.trim();
  if (a.index !== undefined) p.index = a.index;
  if (a.include_unconstructed !== undefined) p.include_unconstructed = a.include_unconstructed;
  return p;
}

/** Every tooltip tool needs the commands themselves — plugin protocol 12. */
function tooltipTool<S extends z.ZodObject<z.ZodRawShape>>(spec: {
  name: string;
  description: string;
  input: S;
  annotations: ToolAnnotations;
  targeted: boolean;
  params: (args: z.infer<S>) => Record<string, unknown>;
}): ToolDef {
  return defineTool({
    name: spec.name,
    domain: "pie",
    command: spec.name,
    description: spec.description,
    input: spec.input,
    annotations: spec.annotations,
    handler: async (args, ctx) => {
      if (spec.targeted) {
        const bad = checkTarget(args as TargetArgs);
        if (bad) return bad;
      }
      const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.pieTooltip, spec.name);
      if (tooOld) return tooOld;
      const idempotent = spec.annotations.readOnlyHint === true && spec.annotations.idempotentHint === true;
      return ctx.conn.sendCommand(spec.name, spec.params(args), { idempotent });
    },
  });
}

const pieTooltipRead = tooltipTool({
  name: "pie_tooltip_read",
  description:
    "Read a UMG widget's tooltip in the running PIE session — no hover, cursor or focus needed. " +
    TARGET_RULE +
    " Returns widget {name, class, path, visibility, is_visible, chain_visible (it and every parent " +
    "visible), enabled, geometry (mcp_widget_rect's fields: laid_out, screen, viewport, viewport_center, …), " +
    "text for a TextBlock}; tooltip {text (what a hover shows: Slate's live text for a text tooltip, else " +
    "the UMG ToolTipText), has_tooltip, custom_widget, umg {tooltip_text, tooltip_text_bound, " +
    "tooltip_widget {name, class, texts[]} | null, tooltip_widget_bound}, slate {has_slate_widget, present, " +
    "empty, interactive, kind ('text'|'custom_widget'|'delegate_widget'|'other'|'empty'|'none'), " +
    "slate_type, text}, umg_and_slate_text_agree}; hover — the tooltip Slate would pick for a cursor resting " +
    "on the widget's centre (the engine's own leaf-to-root walk, replayed at that point): {available, " +
    "tooltip_source ('self'|'descendant'|'ancestor'|'other'|'none'), provider_widget, provider_path, text, " +
    "same_tooltip_as_widget, widget_in_path, widget_under_point, point_viewport}; subtree[] (depth-first, " +
    "≤ subtree_max_nodes) {depth, name, class, visibility, laid_out, local_size, desired_size, viewport, " +
    "text, tooltip_text}; held_tooltip (pie_tooltip_show's state); tooltips_allowed. A tooltip built by " +
    "a bound ToolTipWidgetDelegate is reported (kind 'delegate_widget') but not built, so its text is not " +
    "read. Read-only.",
  input: z.object({
    ...targetShape,
    subtree_depth: z.number().int().min(0).max(8).default(2).describe("Levels of children listed (0 = the widget only). Default 2."),
    subtree_max_nodes: z.number().int().min(1).max(200).default(40).describe("Cap on subtree[] entries. Default 40."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  targeted: true,
  params: (a) => ({ ...targetParams(a), subtree_depth: a.subtree_depth, subtree_max_nodes: a.subtree_max_nodes }),
});

const pieTooltipShow = tooltipTool({
  name: "pie_tooltip_show",
  description:
    "Make Slate display a UMG widget's OWN tooltip in the running PIE session, where a cursor resting on " +
    "the widget's centre would put it (centre + the engine's 12 x 8 px offset), without moving the OS " +
    "cursor and without the editor being foreground. " +
    TARGET_RULE +
    " Goes through FSlateApplication::SpawnToolTip (the engine's tooltip window, fade-in and placement); the " +
    "tooltip is held — reported as interactive so the engine does not close it the next frame for lack of " +
    "a real hover — until duration_ms passes, pie_tooltip_hide, the next pie_tooltip_show, or PIE ends. A " +
    "REAL hover over another widget that has a tooltip still replaces it, as it would any tooltip " +
    "(held_tooltip.last_ended.reason 'closed_by_engine'). While held, the tooltip window takes mouse input " +
    "inside window_viewport — clicks aimed there land on the tooltip; hide it before clicking under it. " +
    "Refused when the widget has no (non-empty) tooltip (invalid_argument, with the tooltip report), is not " +
    "laid out or its PIE window is minimized (engine_busy), or tooltips are disabled application-wide " +
    "(feature_disabled). Returns shown, widget, tooltip (as pie_tooltip_read), text, anchor_screen, " +
    "window_screen / window_viewport (the tooltip window's rect), duration_ms, settle_ms (wait this long " +
    "before pie_tooltip_capture: the engine fades and slides the window in), engine_conditions. To SEE it: " +
    "pie_tooltip_capture — editor_screenshot and pie_capture_from_pose do not include the tooltip window. " +
    "No dry run.",
  input: z.object({
    ...targetShape,
    duration_ms: z
      .number()
      .int()
      .min(TOOLTIP_DURATION_MS.min)
      .max(TOOLTIP_DURATION_MS.max)
      .default(TOOLTIP_DURATION_MS.default)
      .describe(`How long the tooltip is held, ms (${TOOLTIP_DURATION_MS.min}..${TOOLTIP_DURATION_MS.max}, default ${TOOLTIP_DURATION_MS.default}).`),
  }),
  annotations: { destructiveHint: false },
  targeted: true,
  params: (a) => ({ ...targetParams(a), duration_ms: a.duration_ms }),
});

const pieTooltipCapture = tooltipTool({
  name: "pie_tooltip_capture",
  description:
    "Screenshot a shown tooltip: a PNG of the PIE game viewport (incl. its UMG layer) with the tooltip " +
    "window composited at its on-screen position, plus the tooltip window alone (<name>_tooltip.png). Both " +
    "are read back from Slate's renderer (FSlateApplication::TakeScreenshot), so the editor need not be " +
    "foreground; the PIE window must not be minimized (engine_busy, requires_visible_window). Captures the " +
    "tooltip held by pie_tooltip_show, else any tooltip the engine is showing (source 'held'|'engine'). " +
    "No tooltip up → window_not_found (with held_tooltip.last_ended saying why it ended). Within settle_ms " +
    "of the show → engine_busy with retry_after_ms (the window is still sliding into place). Returns status " +
    "'captured', path (composite), tooltip_path, source, widget_path, text, image_size, viewport_in_image, " +
    "tooltip_in_image, tooltip_screen, tooltip_viewport, tooltip_inside_viewport (false: the canvas grew " +
    "past the viewport, black there), pie_viewport_pixels. Does not end the hold.",
  input: z.object({
    filename: z
      .string()
      .default("")
      .describe("Bare file name (no folders). Default MCP_Tooltip_YYYYMMDD_HHMMSS(.png); <name>_tooltip.png beside it."),
    directory: z.string().default("").describe("Output directory. Default: project Screenshots folder."),
  }),
  annotations: { readOnlyHint: true },
  targeted: false,
  params: (a) => {
    const p: Record<string, unknown> = {};
    if (a.filename) p.filename = a.filename;
    if (a.directory) p.directory = a.directory;
    return p;
  },
});

const pieTooltipHide = tooltipTool({
  name: "pie_tooltip_hide",
  description:
    "Close the tooltip pie_tooltip_show is holding. Idempotent: with nothing held it succeeds with " +
    "was_held false. Returns was_held, closed (false when the engine had already closed it), widget_path, " +
    "held_tooltip (last_ended.reason 'hidden'). No dry run.",
  input: z.object({}),
  annotations: { destructiveHint: false, idempotentHint: true },
  targeted: false,
  params: () => ({}),
});

export const pieTooltipTools: ToolDef[] = [pieTooltipRead, pieTooltipShow, pieTooltipCapture, pieTooltipHide];
