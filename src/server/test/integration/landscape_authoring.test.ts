/**
 * Landscape authoring: landscape_create_from_heightmap + landscape_delete (GAP-136, protocol 16).
 *
 * Positive path (FIXTURE-EDITOR ONLY, like the spawn-based tests of landscape.test.ts): create a small
 * 8x8-vertex landscape (one 7-quad component) from an inline height grid with a few hole vertices, read
 * it back through landscape_inspect / landscape_read_heightmap (the samples must equal the grid), then
 * delete it through landscape_delete and check nothing with its label remains. A created landscape has
 * a valid guid (ALandscapeProxy::Import), so its delete does not arm the bare-spawn Tick crash — but the
 * tests still run only against a disposable fixture editor: they add and remove real level actors.
 *
 * The negatives never spawn and always run. landscape_create_from_heightmap refuses an editor that cannot
 * render (-nullrhi) before any other check, so each create negative accepts that refusal as the answer
 * of a headless editor and otherwise asserts its own error.
 */

import { test, expect } from "bun:test";
import { editorSuite } from "../harness/suite.ts";

/** Set ONLY when the live editor is a disposable fixture instance. */
const FIXTURE: boolean = process.env.UE_MCP_FIXTURE_EDITOR === "1";

const LABEL = "MCPTest_LandscapeAuthoring";
const MISSING = "MCPTest_NoSuchLandscape";
const N = 8; // 8 vertices = 7 quads = quads_per_section 7, one section, one component
// Far corner, away from anything real in a shared attached level.
const LOCATION = { x: 200000.0, y: 200000.0, z: -20000.0 };

/** A ramp along x plus a bump along y, all inside uint16. */
const HEIGHTS: number[] = Array.from({ length: N * N }, (_, i) => 32768 + (i % N) * 128 + Math.floor(i / N) * 16);
/** Two hole vertices (> 170). */
const VISIBILITY: number[] = Array.from({ length: N * N }, (_, i) => (i === 9 || i === 10 ? 255 : 0));

const BASE = { label: LABEL, width: N, height: N, heights: HEIGHTS, location: LOCATION };

/** A headless (-nullrhi) editor refuses every create before its own checks; that is a valid answer. */
function headless(resp: any): boolean {
  return resp.status === "error" && resp.error_code === "feature_disabled" && String(resp.error).includes("nullrhi");
}

editorSuite("landscape_authoring", (ctx) => {
  test("landscape_delete_unknown_name_is_actor_not_found", async () => {
    for (const dry_run of [true, false]) {
      const resp: any = await ctx.mcp.call("landscape_delete", { actor_name: MISSING, dry_run });
      expect(resp.status).toBe("error");
      expect(resp.error_code).toBe("actor_not_found");
    }
  });

  test("landscape_create_dry_run_reports_the_plan_and_spawns_nothing", async () => {
    const resp: any = await ctx.mcp.call("landscape_create_from_heightmap", { ...BASE, visibility: VISIBILITY, dry_run: true });
    if (headless(resp)) return;
    expect(resp.status).toBe("success");
    const plan = resp.result.diff.actors_added[0];
    expect(plan.label).toBe(LABEL);
    expect(plan.quads_per_section).toBe(7);
    expect(plan.sections_per_component).toBe(1);
    expect(plan.components_x).toBe(1);
    expect(plan.components_y).toBe(1);
    expect(plan.hole_vertices).toBe(2);
    expect(plan.raw_min).toBe(Math.min(...HEIGHTS));
    expect(plan.raw_max).toBe(Math.max(...HEIGHTS));
    expect(plan.z_step_cm).toBeCloseTo(100 / 128, 6);
    const listing: any = await ctx.mcp.expect("landscape_inspect", {});
    expect(listing.landscapes.map((e: any) => e.name)).not.toContain(LABEL);
  });

  test("landscape_create_refuses_a_grid_that_fits_no_layout", async () => {
    // 10x10 vertices = 9 quads: no section size divides 9 -> refused with the padded size in the hint.
    const resp: any = await ctx.mcp.call("landscape_create_from_heightmap", {
      ...BASE,
      width: 10,
      height: 10,
      heights: Array.from({ length: 100 }, () => 32768),
      dry_run: true,
    });
    if (headless(resp)) return;
    expect(resp.status).toBe("error");
    expect(resp.error_code).toBe("invalid_argument");
    expect(String(resp.error_hint ?? "")).toContain("15x15");
  });

  test("landscape_create_refuses_a_wrong_sample_count", async () => {
    const resp: any = await ctx.mcp.call("landscape_create_from_heightmap", { ...BASE, heights: HEIGHTS.slice(1), dry_run: true });
    if (headless(resp)) return;
    expect(resp.status).toBe("error");
    expect(resp.error_code).toBe("invalid_argument");
  });

  test.skipIf(!FIXTURE)("landscape_create_read_back_delete_round_trip", async () => {
    // Idempotent re-runs: remove a leftover from an earlier failed run (a created one has a valid guid).
    const leftover: any = await ctx.mcp.call("landscape_delete", { actor_name: LABEL });
    expect(leftover.status === "success" || leftover.error_code === "actor_not_found").toBe(true);

    const created: any = await ctx.mcp.expect("landscape_create_from_heightmap", { ...BASE, visibility: VISIBILITY });
    try {
      expect(created.created).toBe(true);
      expect(created.actor).toBe(LABEL);
      expect(created.landscape_components).toBe(1);
      expect(created.readback.matches).toBe(true);
      expect(created.readback.mismatched_samples).toBe(0);

      const inspect: any = await ctx.mcp.expect("landscape_inspect", { actor_name: LABEL });
      expect(inspect.count).toBe(1);
      expect(inspect.landscapes[0].component_size_quads).toBe(7);

      const read: any = await ctx.mcp.expect("landscape_read_heightmap", { actor_name: LABEL, include_samples: true });
      expect(read.samples_included).toBe(true);
      expect(read.samples).toEqual(HEIGHTS);
      expect(read.height_stats.min_world_z).toBeCloseTo(LOCATION.z + (Math.min(...HEIGHTS) - 32768) * 100 / 128, 3);

      const dry: any = await ctx.mcp.call("landscape_delete", { actor_name: LABEL, dry_run: true });
      expect(dry.status).toBe("success");
      expect(dry.result.diff.actors_removed.some((a: any) => a.role === "landscape" && a.label === LABEL)).toBe(true);
    } finally {
      const del: any = await ctx.mcp.call("landscape_delete", { actor_name: LABEL });
      expect(del.status).toBe("success");
      expect(del.result.still_registered_with_subsystem).toEqual([]);
      expect(del.result.remaining_proxies_with_guid).toBe(0);
      expect(del.result.landscape_info_remaining).toBe(false);
    }
    const after: any = await ctx.mcp.call("landscape_inspect", { actor_name: LABEL });
    expect(after.error_code).toBe("actor_not_found");
  });

  test.skipIf(!FIXTURE)("landscape_create_refuses_a_used_label", async () => {
    const created: any = await ctx.mcp.expect("landscape_create_from_heightmap", BASE);
    try {
      expect(created.created).toBe(true);
      const again: any = await ctx.mcp.call("landscape_create_from_heightmap", { ...BASE, dry_run: true });
      expect(again.status).toBe("error");
      expect(again.error_code).toBe("name_collision");
    } finally {
      await ctx.mcp.call("landscape_delete", { actor_name: LABEL });
    }
  });
});
