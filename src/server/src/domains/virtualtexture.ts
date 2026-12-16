/**
 * Domain: rvt — Runtime Virtual Textures: the asset (rvt_create), the volume that places it
 * in a level (rvt_volume_fit), the landscape that draws into it
 * (landscape_set_virtual_textures) and one read tool for all three (rvt_inspect).
 *
 * Wire commands equal the tool names. The three mutators are PIE-blocked and accept
 * dry_run. All four need plugin protocol 18 (an older binary answers "Unknown command").
 * A material writes into the texture through a Runtime Virtual Texture Output node:
 * material_add_expression expression_type "RuntimeVirtualTextureOutput" (same protocol level).
 */

import { z } from "zod";
import type { ToolDef } from "../registry/types.ts";
import { PLUGIN_PROTOCOL, defineTool, pluginTooOld } from "./_shared.ts";
import { dryRun } from "./_schemas.ts";

const MATERIAL_TYPES = [
  "BaseColor",
  "Mask4",
  "BaseColor_Normal_Roughness",
  "BaseColor_Normal_Specular",
  "BaseColor_Normal_Specular_YCoCg",
  "BaseColor_Normal_Specular_Mask_YCoCg",
  "WorldHeight",
  "Displacement",
] as const;

/** Copy the keys the caller gave (never send an undefined). */
function given<T extends Record<string, unknown>>(args: T, keys: readonly (keyof T & string)[]): Record<string, unknown> {
  const p: Record<string, unknown> = {};
  for (const k of keys) if (args[k] !== undefined) p[k] = args[k];
  return p;
}

const rvtCreate = defineTool({
  name: "rvt_create",
  domain: "rvt",
  command: "rvt_create",
  description:
    "Create a NEW RuntimeVirtualTexture asset and save it. asset_path is the package path " +
    "(/Game/.../RVT_Name); an existing asset is refused (name_collision). material_type is the " +
    "texture's content (ERuntimeVirtualTextureMaterialType); a material that samples the asset must " +
    "use the same type. tile_count, tile_size, tile_border_size and remove_low_mips are the asset's " +
    "own settings, not texel counts: tiles per side = 2^tile_count, texels per tile = 2^(tile_size+6), " +
    "so the virtual size is 2^(tile_count+tile_size+6) texels per side. Every omitted setting keeps the " +
    "engine default. dry_run returns diff.assets_added. A real run returns asset {path, material_type, " +
    "tile_count, tile_size_texels, size_texels, layer_formats[], compress_textures, ...}. Runtime " +
    "virtual textures need the project setting r.VirtualTextures (rvt_inspect reports it). Blocked " +
    "during PIE. Needs plugin protocol 18.",
  input: z.object({
    asset_path: z.string().min(1).describe("Package path of the new asset, e.g. /Game/World/Ground/RVT_Ground."),
    material_type: z.enum(MATERIAL_TYPES).optional().describe("Texture content; omit for the engine default (BaseColor_Normal_Specular)."),
    tile_count: z.number().int().min(0).max(12).optional().describe("Exponent: 2^n tiles per side (engine default 8)."),
    tile_size: z.number().int().min(0).max(4).optional().describe("Exponent: 2^(n+6) texels per tile (engine default 2 = 256)."),
    tile_border_size: z.number().int().min(0).max(4).optional().describe("Tile border setting (engine default 2)."),
    remove_low_mips: z.number().int().min(0).max(5).optional().describe("Number of low mips to remove (engine default 0)."),
    compress_textures: z.boolean().optional().describe("Enable texture compression (engine default true)."),
    use_low_quality_compression: z.boolean().optional().describe("BaseColor_Normal_Roughness only: the cheaper 16-bit formats."),
    adaptive: z.boolean().optional().describe("Enable the adaptive page table (engine default false)."),
    continuous_update: z.boolean().optional().describe("Enable continuous page updates (engine default false)."),
    dry_run: dryRun.describe("When true, validate and return the plan; nothing is created."),
  }),
  annotations: { blockedDuringPie: true },
  handler: async (args, ctx) => {
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.runtimeVirtualTextures, "rvt_create");
    if (tooOld) return tooOld;
    return ctx.conn.sendCommand("rvt_create", {
      asset_path: args.asset_path,
      dry_run: args.dry_run,
      ...given(args, [
        "material_type", "tile_count", "tile_size", "tile_border_size", "remove_low_mips",
        "compress_textures", "use_low_quality_compression", "adaptive", "continuous_update",
      ]),
    });
  },
});

const rvtInspect = defineTool({
  name: "rvt_inspect",
  domain: "rvt",
  command: "rvt_inspect",
  description:
    "Read-only. With asset_path: that RuntimeVirtualTexture's settings (asset {material_type, " +
    "tile_count, tile_size_texels, size_texels, layer_formats[], ...}). Always: " +
    "virtual_textures_enabled (the r.VirtualTextures project setting), and for the editor world " +
    "volumes[] (every RuntimeVirtualTextureVolume: label, level, virtual_texture, bounds_align_actor, " +
    "location, size_cm, bounds_min/max, texel_cm_x/y = world cm per texel of the highest mip) and " +
    "landscapes[] (every landscape proxy: label, class, guid, virtual_textures[], draw_in_main_pass). " +
    "Needs plugin protocol 18.",
  input: z.object({
    asset_path: z.string().default("").describe("Optional RuntimeVirtualTexture asset path to describe."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: async (args, ctx) => {
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.runtimeVirtualTextures, "rvt_inspect");
    if (tooOld) return tooOld;
    return ctx.conn.sendCommand("rvt_inspect", args.asset_path ? { asset_path: args.asset_path } : {});
  },
});

const rvtVolumeFit = defineTool({
  name: "rvt_volume_fit",
  domain: "rvt",
  command: "rvt_volume_fit",
  description:
    "Place a RuntimeVirtualTexture in the editor world: reuse the RuntimeVirtualTextureVolume already " +
    "bound to virtual_texture (more than one is refused, ambiguous_target) or spawn one in the current " +
    "level, bind the asset, set bounds_actor as its Bounds Align Actor and fit it with the editor's own " +
    "Set Bounds. The fitted box holds bounds_actor (a landscape counts with all its components) AND " +
    "every primitive in the world that already draws into the asset. expand_bounds (cm) and " +
    "snap_to_landscape are the volume's own options; omitted = unchanged. dry_run returns " +
    "diff.actors_added or diff.actors_updated with the target's bounds. A real run returns volume " +
    "{label, location, size_cm, bounds_min/max, texel_cm_x/y}, reused, covers_bounds_actor_xy. The " +
    "level is NOT saved (level_save). Blocked during PIE. Needs plugin protocol 18.",
  input: z.object({
    virtual_texture: z.string().min(1).describe("RuntimeVirtualTexture asset path."),
    bounds_actor: z.string().min(1).describe("Label or name of the actor to fit to (a landscape, a floor mesh)."),
    label: z.string().min(1).optional().describe("Label for a NEW volume (default RVTVolume_<asset name>); ignored when one is reused."),
    expand_bounds: z.number().min(0).optional().describe("Centimetres added on every side of the fitted bounds."),
    snap_to_landscape: z.boolean().optional().describe("The volume's Snap To Landscape option (texels on landscape vertices; can make the volume larger than the landscape)."),
    dry_run: dryRun.describe("When true, validate and return the plan; nothing is spawned or moved."),
  }),
  annotations: { blockedDuringPie: true },
  handler: async (args, ctx) => {
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.runtimeVirtualTextures, "rvt_volume_fit");
    if (tooOld) return tooOld;
    return ctx.conn.sendCommand("rvt_volume_fit", {
      virtual_texture: args.virtual_texture,
      bounds_actor: args.bounds_actor,
      dry_run: args.dry_run,
      ...given(args, ["label", "expand_bounds", "snap_to_landscape"]),
    });
  },
});

const landscapeSetVirtualTextures = defineTool({
  name: "landscape_set_virtual_textures",
  domain: "landscape",
  command: "landscape_set_virtual_textures",
  description:
    "Set which RuntimeVirtualTextures a landscape draws into (its Draw in Virtual Textures list) and, " +
    "optionally, its Draw in Main Pass mode. virtual_textures is the COMPLETE list of asset paths; [] " +
    "clears it. draw_in_main_pass: Always (drawn in the scene and into the texture — the engine default " +
    "for a landscape), Exclusive, Never; omitted = unchanged. The landscape material must have a Runtime " +
    "Virtual Texture Output node or nothing is drawn into the texture. actor_name must be the ALandscape " +
    "(a streaming proxy is refused). dry_run returns diff.properties_changed [{actor, prop, before, " +
    "after}]. A real run goes through PostEditChangeProperty and reads back proxies[] (the landscape and " +
    "each loaded streaming proxy); a proxy that did not take the value is an error. The level is NOT " +
    "saved (level_save). Blocked during PIE. Needs plugin protocol 18.",
  input: z.object({
    actor_name: z.string().min(1).describe("Landscape actor label or FName."),
    virtual_textures: z.array(z.string().min(1)).describe("Complete list of RuntimeVirtualTexture asset paths; [] clears."),
    draw_in_main_pass: z.enum(["Always", "Exclusive", "Never"]).optional().describe("ERuntimeVirtualTextureMainPassType; omit to leave unchanged."),
    dry_run: dryRun.describe("When true, return before/after and change nothing."),
  }),
  annotations: { blockedDuringPie: true },
  handler: async (args, ctx) => {
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.runtimeVirtualTextures, "landscape_set_virtual_textures");
    if (tooOld) return tooOld;
    return ctx.conn.sendCommand("landscape_set_virtual_textures", {
      actor_name: args.actor_name,
      virtual_textures: args.virtual_textures,
      dry_run: args.dry_run,
      ...given(args, ["draw_in_main_pass"]),
    });
  },
});

export const virtualTextureTools: ToolDef[] = [
  rvtCreate,
  rvtInspect,
  rvtVolumeFit,
  landscapeSetVirtualTextures,
];
