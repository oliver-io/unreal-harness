/**
 * Domain: landscape — inspection (GAPS #13) and whole-landscape authoring (GAP-136).
 *
 * Read tools: landscape_inspect / landscape_list_layers / landscape_read_heightmap.
 * Authoring: landscape_create_from_heightmap builds a NEW landscape from a uint16 height
 * grid through the engine's own import path (ALandscapeProxy::Import — what the editor's
 * New Landscape → Import button calls), and landscape_delete removes one without arming
 * the ULandscapeSubsystem::Tick crash a bare-spawned landscape leaves behind. Brush work
 * (sculpt / smooth / paint strokes on an existing landscape) stays out of scope.
 * Wire commands equal the tool names. The two authoring tools are PIE-blocked, accept
 * dry_run, and need plugin protocol 16.
 */

import { z } from "zod";
import type { ToolDef } from "../registry/types.ts";
import { PLUGIN_PROTOCOL, bridgeTool, defineTool, pluginTooOld } from "./_shared.ts";
import { Rotator, Vec3, dryRun } from "./_schemas.ts";
import { envelopeError } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";

const landscapeInspect = bridgeTool({
  name: "landscape_inspect",
  domain: "landscape",
  description:
    "Enumerate landscape actors in the editor world and their core properties (read-only). " +
    "Returns landscapes[] with name, class (Landscape / LandscapeStreamingProxy), guid, " +
    "location, scale, component_size_quads, subsection_size_quads, num_subsections, material, " +
    "extent_quads {min/max/width/height}, and paint_layer_count. Omit actor_name to list all.",
  input: z.object({
    actor_name: z
      .string()
      .default("")
      .describe("Optional landscape actor label/name to inspect; empty lists every landscape."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  params: (a) => (a.actor_name ? { actor_name: a.actor_name } : {}),
});

const landscapeListLayers = bridgeTool({
  name: "landscape_list_layers",
  domain: "landscape",
  description:
    "List a landscape's paint (target) layers (read-only). Returns layers[] with name, " +
    "layer_info_object (asset path, or empty if unassigned), and assigned (bool). Omit " +
    "actor_name to use the first landscape in the world.",
  input: z.object({
    actor_name: z
      .string()
      .default("")
      .describe("Landscape actor label/name; empty uses the first landscape in the world."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  params: (a) => (a.actor_name ? { actor_name: a.actor_name } : {}),
});

const landscapeReadHeightmap = bridgeTool({
  name: "landscape_read_heightmap",
  domain: "landscape",
  description:
    "Read a bounded summary of a landscape's heightmap (read-only, editor-only). Returns the " +
    "resolved region, samples_read, and height_stats (min/max/mean raw uint16 + min/max world Z). " +
    "Never dumps a full grid inline: large regions must be narrowed with region or written to " +
    "export_path. Set include_samples to also return a small inline grid (<=256x256). " +
    "Pass export_path (.r16) to write the raw row-major uint16 grid to disk.",
  input: z.object({
    actor_name: z
      .string()
      .default("")
      .describe("Landscape actor label/name; empty uses the first landscape in the world."),
    region: z
      .object({
        min_x: z.number().int(),
        min_y: z.number().int(),
        max_x: z.number().int(),
        max_y: z.number().int(),
      })
      .partial()
      .optional()
      .describe("Optional quad-space sub-region (clamped to the landscape extent)."),
    export_path: z
      .string()
      .default("")
      .describe("Optional absolute filesystem path to write the raw .r16 heightmap grid."),
    include_samples: z
      .boolean()
      .default(false)
      .describe("If true and the region is <=256x256, include an inline row-major samples[] grid."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  params: (a) => {
    const p: Record<string, unknown> = {};
    if (a.actor_name) p.actor_name = a.actor_name;
    if (a.region) p.region = a.region;
    if (a.export_path) p.export_path = a.export_path;
    if (a.include_samples) p.include_samples = a.include_samples;
    return p;
  },
});

// ── Authoring (GAP-136) ──────────────────────────────────────────────────────

/** One paint layer of landscape_create_from_heightmap. */
const PaintLayer = z
  .object({
    layer_info_path: z
      .string()
      .min(1)
      .describe("Content path of an existing LandscapeLayerInfoObject (not the visibility layer)."),
    weights_path: z
      .string()
      .min(1)
      .optional()
      .describe("Absolute path to a raw row-major uint8 grid of width*height weights (0..255)."),
    weights: z
      .array(z.number().int().min(0).max(255))
      .optional()
      .describe("Inline row-major uint8 weights (small grids only, at most 257*257 samples)."),
  });

const landscapeCreateFromHeightmap = defineTool({
  name: "landscape_create_from_heightmap",
  domain: "landscape",
  command: "landscape_create_from_heightmap",
  description:
    "Create a NEW landscape actor in the editor world's current level from a uint16 height grid, " +
    "through the engine's own import path (ALandscapeProxy::Import, as the editor's New Landscape → " +
    "Import button). The grid is width x height VERTICES, row-major (row = constant y, x increasing). " +
    "(width-1) and (height-1) must both be a multiple of quads_per_section*sections_per_component " +
    "(quads 7/15/31/63/127/255, sections 1/2); omit both to search an exact fit — a grid that fits no " +
    "layout is refused with the smallest padded size in the hint (no implicit padding). Height mapping: " +
    "world z = location.z + (raw - 32768) * scale.z / 128; scale.x/y = cm per quad (default scale " +
    "100,100,100). Optional visibility grid (uint8, > 170 = hole; a hole is whole cells in collision " +
    "and renders only with a material that has a Landscape Visibility Mask), optional material and " +
    "paint_layers. Everything is validated BEFORE anything is spawned. dry_run returns the plan " +
    "(layout, components, extent, raw and world z range, hole count, World Partition). A real run " +
    "merges the edit layers and reads the heights back (readback.matches). Refused during PIE and in an " +
    "editor that cannot render (-nullrhi: the layer merge never runs). The level is NOT saved " +
    "(level_save). Needs plugin protocol 16.",
  input: z.object({
    label: z.string().min(1).describe("Actor label of the new landscape; must be unused in the editor world."),
    width: z.number().int().min(2).describe("Vertices along X (columns)."),
    height: z.number().int().min(2).describe("Vertices along Y (rows)."),
    heightmap_path: z
      .string()
      .min(1)
      .optional()
      .describe("Absolute path to a headerless raw grid of width*height uint16 little-endian samples (.r16/.raw)."),
    heights: z
      .array(z.number().int().min(0).max(65535))
      .optional()
      .describe("Inline row-major uint16 samples (small grids only, at most 257*257). Give this OR heightmap_path."),
    visibility_path: z
      .string()
      .min(1)
      .optional()
      .describe("Absolute path to a raw row-major uint8 grid (width*height): > 170 marks a hole vertex."),
    visibility: z
      .array(z.number().int().min(0).max(255))
      .optional()
      .describe("Inline row-major uint8 visibility grid (small grids only)."),
    quads_per_section: z
      .number()
      .int()
      .optional()
      .describe("7, 15, 31, 63, 127 or 255; omit to search."),
    sections_per_component: z.number().int().optional().describe("1 or 2; omit to search."),
    location: Vec3.optional().describe("World location of vertex (0,0) at raw 32768 (default 0,0,0)."),
    rotation: Rotator.optional().describe("Actor rotation (default 0,0,0)."),
    scale: Vec3.optional().describe("Actor scale: x/y = cm per quad, z = cm per 128 raw units (default 100,100,100)."),
    material: z
      .string()
      .min(1)
      .optional()
      .describe("Material or Material Instance content path for LandscapeMaterial."),
    paint_layers: z
      .array(PaintLayer)
      .optional()
      .describe("Weight-blended paint layers [{layer_info_path, weights_path | weights}]."),
    grid_size_components: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe("World Partition worlds only: components per streaming proxy (editor default 2)."),
    dry_run: dryRun.describe("When true, validate everything and return the plan; nothing is spawned."),
  }),
  annotations: { blockedDuringPie: true },
  handler: async (args, ctx) => {
    // Mirrors the C++ check (LandscapeCreateLoadGrid) so a malformed call costs no round-trip.
    const exactlyOne: [string, unknown, string, unknown][] = [
      ["heightmap_path", args.heightmap_path, "heights", args.heights],
      ...(args.paint_layers ?? []).map(
        (l, i): [string, unknown, string, unknown] => [
          `paint_layers[${i}].weights_path`, l.weights_path, `paint_layers[${i}].weights`, l.weights,
        ],
      ),
    ];
    for (const [a, va, b, vb] of exactlyOne) {
      if ((va === undefined) === (vb === undefined)) {
        return envelopeError(`landscape_create_from_heightmap: give exactly one of ${a} or ${b}`, {
          code: ErrorCode.INVALID_ARGUMENT,
          hint: "A raw file path is the normal form; an inline array is for small test grids. Nothing was sent to the editor.",
        });
      }
    }
    if (args.visibility_path !== undefined && args.visibility !== undefined) {
      return envelopeError("landscape_create_from_heightmap: give visibility_path or visibility, not both", {
        code: ErrorCode.INVALID_ARGUMENT,
        hint: "Nothing was sent to the editor.",
      });
    }
    const tooOld = await pluginTooOld(
      ctx.conn,
      PLUGIN_PROTOCOL.landscapeAuthoring,
      "landscape_create_from_heightmap",
    );
    if (tooOld) return tooOld;
    const p: Record<string, unknown> = {
      label: args.label,
      width: args.width,
      height: args.height,
      dry_run: args.dry_run,
    };
    for (const k of [
      "heightmap_path",
      "heights",
      "visibility_path",
      "visibility",
      "quads_per_section",
      "sections_per_component",
      "location",
      "rotation",
      "scale",
      "material",
      "paint_layers",
      "grid_size_components",
    ] as const) {
      if (args[k] !== undefined) p[k] = args[k];
    }
    return ctx.conn.sendCommand("landscape_create_from_heightmap", p);
  },
});

const landscapeDelete = defineTool({
  name: "landscape_delete",
  domain: "landscape",
  command: "landscape_delete",
  description:
    "Delete a landscape (the ALandscape, its streaming proxies and its landscape spline actors) from " +
    "the editor world without leaving ULandscapeSubsystem holding a dead proxy (the bare-spawn " +
    "Tick crash). Refuses: a landscape with an invalid guid (the crash case — nothing is destroyed), " +
    "a streaming proxy instead of its landscape (the hint names the owner), a landscape inside a Level " +
    "Instance that is not being edited, and a World Partition world unless allow_partitioned_world. " +
    "dry_run lists actors_removed. A real run verifies every proxy left the subsystem and that no " +
    "proxy or ULandscapeInfo with the guid remains, else returns an error. The level is NOT saved " +
    "(level_save). Blocked during PIE. Needs plugin protocol 16.",
  input: z.object({
    actor_name: z.string().min(1).describe("Landscape actor label or FName."),
    allow_partitioned_world: z
      .boolean()
      .default(false)
      .describe("Allow the delete in a World Partition world (streaming proxies live in external actor packages)."),
    dry_run: dryRun.describe("When true, list what would be removed and change nothing."),
  }),
  annotations: { destructiveHint: true, blockedDuringPie: true },
  handler: async (args, ctx) => {
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.landscapeAuthoring, "landscape_delete");
    if (tooOld) return tooOld;
    return ctx.conn.sendCommand("landscape_delete", {
      actor_name: args.actor_name,
      allow_partitioned_world: args.allow_partitioned_world,
      dry_run: args.dry_run,
    });
  },
});

export const landscapeTools: ToolDef[] = [
  landscapeInspect,
  landscapeListLayers,
  landscapeReadHeightmap,
  landscapeCreateFromHeightmap,
  landscapeDelete,
];
