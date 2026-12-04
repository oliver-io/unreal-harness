/**
 * Domain: ai — runtime inspection of AI actors (require PIE).
 *
 * Port of the `ai_*` runtime-inspection tools in `src/MCP/server.py`. Each is a
 * thin 1:1 forward through the `ai_eqs_runtime` helper to a wire command of the
 * same name, passing `{ actor_name }` unchanged — ai_get_awareness also forwards an
 * optional `component_class`, refused below plugin protocol 14.
 */

import { z } from "zod";
import type { ToolContext, ToolDef } from "../registry/types.ts";
import { bridgeTool, defineTool, pluginTooOld, PLUGIN_PROTOCOL } from "./_shared.ts";

const aiGetState = bridgeTool({
  name: "ai_get_state",
  domain: "ai",
  description:
    "Inspect the runtime state of an AI actor — StateTree status, active states. Requires PIE.",
  input: z.object({
    actor_name: z.string().min(1).describe("Name of the AI actor to inspect."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
});

const aiGetAwareness = defineTool({
  name: "ai_get_awareness",
  domain: "ai",
  description:
    "Inspect an AI pawn's awareness component — its edit-visible properties (target memory, " +
    "visibility, …) as awareness_properties[]. Requires PIE. Which component: component_class " +
    "(matched with IsA; plugin protocol 14) or, when omitted, the first component whose class " +
    "name contains \"CombatAwareness\". has_awareness:false when none matches.",
  input: z.object({
    actor_name: z.string().min(1).describe("Name of the AI actor to inspect."),
    component_class: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Optional component class to read: short name (\"MyAwarenessComponent\"), native path " +
          "(\"/Script/MyGame.MyAwarenessComponent\") or a Blueprint component class. Matched with " +
          "IsA (subclasses count). Omit for the default \"CombatAwareness\" name match. Needs " +
          "plugin protocol 14 (refused with feature_disabled below it).",
      ),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  command: "ai_get_awareness",
  handler: async (args, ctx: ToolContext) => {
    const params: Record<string, unknown> = { actor_name: args.actor_name };
    if (args.component_class !== undefined) {
      // An older plugin ignores the parameter and silently applies the substring match.
      const tooOld = await pluginTooOld(
        ctx.conn,
        PLUGIN_PROTOCOL.awarenessComponentClass,
        "ai_get_awareness component_class",
      );
      if (tooOld) return tooOld;
      params.component_class = args.component_class;
    }
    // Read-only + idempotent, like the bridgeTool forwards: safe to re-send on a drop.
    return ctx.conn.sendCommand("ai_get_awareness", params, { idempotent: true });
  },
});

const aiGetPerception = bridgeTool({
  name: "ai_get_perception",
  domain: "ai",
  description:
    "Inspect an AI's perception component — perceived actors, stimuli, sense configs. Requires PIE.",
  input: z.object({
    actor_name: z.string().min(1).describe("Name of the AI actor to inspect."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
});

export const aiTools: ToolDef[] = [aiGetState, aiGetAwareness, aiGetPerception];
