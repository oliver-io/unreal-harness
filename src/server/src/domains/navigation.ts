/**
 * Domain: navigation — read-only navmesh queries in the editor world OR a running
 * PIE world, answered from C++ on the world's own navigation system instance
 * (`MCPNavigationCommands.cpp`). See docs/USAGE.md §2.24.
 *
 * Why typed tools and not `editor_python_run`: every reflected navigation function
 * (`unreal.NavigationSystemV1.*`) is static, and while PIE runs a static call from
 * Python raises an engine ensure and a crash-report window (the editor's
 * script-execution hook asks the class default object for its world). From Python,
 * navigation can only be queried with PIE stopped; these tools work in both.
 *
 * None of them mutates anything: no nav data is created, nothing is rebuilt. They
 * are not PIE-blocked and not dry-run-blocked. They need plugin protocol 5 — an
 * older binary does not know the commands.
 */

import { z } from "zod";
import type { ToolDef } from "../registry/types.ts";
import { PLUGIN_PROTOCOL, defineTool, pluginTooOld } from "./_shared.ts";

/** Shared wording for the world-resolution rule — keep in step with docs/USAGE.md §2.24. */
const WORLD_RULE =
  "`world`: \"auto\" (default) queries a running PIE world if there is one, else the editor world; " +
  "\"editor\" / \"pie\" force one (\"pie\" with PIE stopped is not_in_pie). With several PIE worlds " +
  "(a dedicated server and its clients) the one that HAS nav data and is not a network client is " +
  "used. The result's world_type ('pie'|'editor'), world_name, map and net_mode say which world answered.";

const worldParam = z
  .enum(["auto", "editor", "pie"])
  .default("auto")
  .describe("Which world to query: auto (PIE if running, else editor), editor, or pie.");

const agentParam = z
  .string()
  .optional()
  .describe(
    "Supported-agent name (navigation_inspect lists them) to query THAT agent's nav data. Omit for the default nav data.",
  );

const Vec3 = z.object({ x: z.number(), y: z.number(), z: z.number() });

/** Every navigation tool needs the commands themselves — plugin protocol 5. */
function navigationTool<S extends z.ZodObject<z.ZodRawShape>>(spec: {
  name: string;
  description: string;
  input: S;
  params: (args: z.infer<S>) => Record<string, unknown>;
}): ToolDef {
  return defineTool({
    name: spec.name,
    domain: "navigation",
    command: spec.name,
    description: spec.description,
    input: spec.input,
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async (args, ctx) => {
      const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.navigationQueries, spec.name);
      if (tooOld) return tooOld;
      return ctx.conn.sendCommand(spec.name, spec.params(args), { idempotent: true });
    },
  });
}

const navigationInspect = navigationTool({
  name: "navigation_inspect",
  description:
    "What navigation does a world have? Returns has_navigation_system, has_navmesh (some nav data " +
    "actually has geometry), build_in_progress, default_nav_data, nav_data[] {name, class, is_default, " +
    "agent_name, agent_radius, agent_height, default_query_extent, level, bounds {min,max}|null, " +
    "tile_count (Recast navmeshes), has_geometry}, bounds_volumes[] {min, max, level} (the registered " +
    "NavMeshBoundsVolume boxes) and supported_agents[] {name, radius, height}. A world with no " +
    "navigation system, or with a bounds volume but nothing built (tile_count 0), is a SUCCESS that " +
    "says so — check has_navmesh before trusting any query. Read-only; works in the editor world and " +
    "during PIE. " +
    WORLD_RULE,
  input: z.object({ world: worldParam }),
  params: (a) => ({ world: a.world }),
});

const navigationProjectPoint = navigationTool({
  name: "navigation_project_point",
  description:
    "Project one or more world points onto the navmesh (is this spot walkable, and where exactly is the " +
    "navmesh under/near it). For each point: on_navmesh, and when true location {x,y,z} (the projected " +
    "point), distance (3D, point → location) and vertical_offset (location.z - point.z). Also " +
    "on_navmesh_count / off_navmesh_count, nav_data, agent_name and extent_used. `extent` is the " +
    "HALF-size of the search box around each point; omitted, the nav data's default query extent is " +
    "used (commonly 50 x 50 x 250) — a point further than that from any navmesh is on_navmesh:false, " +
    "so pass a tight extent (e.g. {x:5,y:5,z:50}) to ask \"is THIS spot on the navmesh\" and a " +
    "generous one to ask \"what is the nearest navmesh\". Up to 20000 points per call (a survey grid " +
    "in one round trip). A world with no navigation system or no nav data is feature_disabled " +
    "(navigation_inspect explains). Read-only; works in the editor world and during PIE. " +
    WORLD_RULE,
  input: z.object({
    points: z
      .array(Vec3)
      .min(1)
      .max(20000)
      .describe("World locations to project, [{x,y,z}, ...]."),
    extent: Vec3.optional().describe(
      "Half-size {x,y,z} of the search box around each point (world units, >= 0). Omit for the nav data's default.",
    ),
    agent: agentParam,
    world: worldParam,
  }),
  params: (a) => {
    const p: Record<string, unknown> = { points: a.points, world: a.world };
    if (a.extent) p.extent = a.extent;
    if (a.agent) p.agent = a.agent;
    return p;
  },
});

const navigationFindPath = navigationTool({
  name: "navigation_find_path",
  description:
    "Find a navmesh path between two world points and say how good it is. Returns path: " +
    "\"complete\" (reaches the end) | \"partial\" (stops at the closest reachable point — the goal is " +
    "NOT reachable) | \"none\"; path_found, is_complete, is_partial; length (world units along the " +
    "path, null when none), cost, point_count, points[] {x,y,z} (first 2000; points_truncated), " +
    "path_end and path_end_to_goal_distance (how far short a partial path stops), straight_distance, " +
    "start_on_navmesh / end_on_navmesh with start_projected / end_projected (an end that is off the " +
    "navmesh is the usual reason for no path), query_result (the engine's success|fail|error|invalid) " +
    "and search_reached_limit. allow_partial:false turns a partial path into path:\"none\". Uses the " +
    "nav data's default query filter and agent. A world with no navigation system or no nav data is " +
    "feature_disabled (navigation_inspect explains). Read-only; works in the editor world and during PIE. " +
    WORLD_RULE,
  input: z.object({
    start: Vec3.describe("Path start, world location {x,y,z}."),
    end: Vec3.describe("Path goal, world location {x,y,z}."),
    allow_partial: z
      .boolean()
      .default(true)
      .describe("Return a partial path (to the closest reachable point) when the goal is unreachable. Default true."),
    require_navigable_end: z
      .boolean()
      .default(true)
      .describe("Require the goal itself to be on the navmesh (the engine default). false lets the path end near an off-mesh goal."),
    include_points: z.boolean().default(true).describe("Include the path points in the result. Default true."),
    agent: agentParam,
    world: worldParam,
  }),
  params: (a) => {
    const p: Record<string, unknown> = {
      start: a.start,
      end: a.end,
      allow_partial: a.allow_partial,
      require_navigable_end: a.require_navigable_end,
      include_points: a.include_points,
      world: a.world,
    };
    if (a.agent) p.agent = a.agent;
    return p;
  },
});

export const navigationTools: ToolDef[] = [
  navigationInspect,
  navigationProjectPoint,
  navigationFindPath,
];
