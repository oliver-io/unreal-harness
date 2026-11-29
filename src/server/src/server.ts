/**
 * Build the MCP server from the tool registry.
 *
 * Each {@link ToolDef} becomes an SDK tool: the Zod input schema drives
 * validation (strict — `registry/validate.ts` rejects unknown parameters before
 * the handler runs) and — through {@link advertisedTools}, the same registry
 * function `catalog_describe` uses — the advertised JSON Schema. The handler's
 * JSON payload is surfaced as a text content block.
 *
 * Tier-2 meta-tools and the Tier-3 `run` tool register here too (added in P3) —
 * they are just more registry-backed tools.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolRegistry } from "./registry/index.ts";
import type { ToolContext, ToolDef } from "./registry/types.ts";
import { getConnection } from "./bridge/connection.ts";
import { validateToolArgs } from "./registry/validate.ts";
import { envelopeError } from "./bridge/envelope.ts";
import { maybeCompact } from "./compaction/handles.ts";
import { config } from "./config.ts";
import { beginCall } from "./session/liveness.ts";

export const SERVER_INFO = { name: "unreal-harness", version: "0.1.0" } as const;

/**
 * What the SDK is given as every tool's input schema: an object that accepts any
 * keys. The SDK would otherwise validate with a plain `z.object(shape)`, which
 * silently STRIPS undeclared keys before our handler ever sees them — the exact
 * hole `registry/validate.ts` closes. So the SDK passes the raw arguments through
 * and {@link validateToolArgs} is the single validator (unknown keys, types,
 * defaults, aliases) for every tool.
 */
const SDK_PASSTHROUGH_INPUT = z.object({}).passthrough();

// Always-on plumbing domains (not Unreal ops): readiness, discovery, slicing.
const ALWAYS = new Set(["core", "catalog", "result"]);

/** Which tools a surface mode advertises (progressive disclosure — see config). */
function exposedBy(mode: typeof config.surface): (d: ToolDef) => boolean {
  if (mode === "compact") return (d) => ALWAYS.has(d.domain);
  if (mode === "code") return (d) => ALWAYS.has(d.domain) || d.domain === "code";
  return (d) => d.domain !== "code"; // full: everything except opt-in code-mode
}

/** One entry of the `tools/list` response. */
export interface AdvertisedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ReturnType<typeof toMcpAnnotations>;
}

/**
 * The tool list a surface mode advertises over MCP `tools/list` — derived from
 * the registry and nothing else.
 *
 * Every schema a caller can see comes from ONE function,
 * {@link ToolRegistry.inputJsonSchema}: this list (what a client loads at
 * connect time), `catalog_describe` (what an agent reads on demand) and the
 * generated `tests/harness/tool_schemas.json` snapshot. The SDK's own
 * Zod→JSON-Schema conversion is deliberately NOT used for advertising, so the
 * two views cannot disagree about a tool within one server process
 * (`test/advertised-schema.test.ts` pins that).
 */
export function advertisedTools(
  registry: ToolRegistry,
  surface: typeof config.surface = config.surface,
): AdvertisedTool[] {
  return registry
    .all()
    .filter(exposedBy(surface))
    .map((def) => ({
      name: def.name,
      description: def.description,
      inputSchema: registry.inputJsonSchema(def.name)!,
      annotations: toMcpAnnotations(def.name, def.annotations),
    }));
}

export function buildServer(
  registry: ToolRegistry,
  opts?: { surface?: typeof config.surface },
): McpServer {
  const server = new McpServer(SERVER_INFO);
  const conn = getConnection();
  const surface = opts?.surface ?? config.surface;
  const expose = exposedBy(surface);

  // A client normally calls `tools/list` right after `initialize`. One that calls
  // a tool WITHOUT having listed in this session is working from a tool list it
  // cached earlier — typically from a previous server process, i.e. this server
  // was restarted (possibly with changed schemas) underneath a live client, which
  // re-initialized on the 404 but kept its old list. That is how a session ends
  // up holding schemas that disagree with `catalog_describe`. Tell such a client,
  // once, that the list changed so it re-fetches it.
  let clientListedTools = false;
  let staleListNudged = false;

  for (const def of registry.all().filter(expose)) {
    server.registerTool(
      def.name,
      {
        description: def.description,
        // The SDK does NOT validate: it hands the raw arguments through and
        // validateToolArgs (below) checks them against def.input — strictly. What
        // is ADVERTISED comes from advertisedTools(), never from this schema.
        inputSchema: SDK_PASSTHROUGH_INPUT,
        annotations: toMcpAnnotations(def.name, def.annotations),
      },
      async (args: unknown, extra) => {
        // Any tool call proves the session's client is alive (PIE lease heartbeat),
        // from its start until it has returned — a long-running call is activity
        // for its whole duration. (A sessionless client maps onto the shared
        // anonymous id.)
        const callDone = beginCall(extra?.sessionId);
        if (!clientListedTools && !staleListNudged) {
          staleListNudged = true;
          // Rides this request's response stream; a client that ignores the
          // notification is unaffected, and a failed send must not fail the call.
          void extra
            ?.sendNotification?.({ method: "notifications/tools/list_changed" })
            ?.catch(() => {});
        }
        // Per-call context: the SDK gives us this request's session id (one per
        // agent) and an abort signal that also fires on transport close. Both
        // feed cross-session coordination (the PIE lease).
        const ctx: ToolContext = {
          conn,
          sessionId: extra?.sessionId,
          signal: extra?.signal,
        };
        // Strict validation: an unknown parameter, a wrong type or a missing
        // required one is refused here, before the handler — nothing reaches the
        // editor. The envelope is returned with the protocol-level isError flag,
        // as the SDK's own validation failures were.
        const checked = validateToolArgs(def, args);
        if (!checked.ok) {
          callDone();
          return {
            content: [{ type: "text" as const, text: JSON.stringify(checked.error) }],
            isError: true,
          };
        }
        let payload: unknown;
        try {
          // checked.args has defaults applied and concept-aliased params (e.g.
          // blueprint_name → blueprint_path) folded onto their canonical key.
          payload = await def.handler(checked.args as never, ctx);
        } catch (err) {
          payload = envelopeError(err);
        } finally {
          callDone();
        }
        // Result compaction is a no-op unless config.maxResultBytes > 0; never
        // applied to plumbing tools (their results are already small/meta).
        if (!ALWAYS.has(def.domain) && def.domain !== "code") {
          payload = maybeCompact(payload, config.maxResultBytes);
        }
        // Parity with the Python/FastMCP server: a structured bridge error
        // (status:"error" + error_code) is a SUCCESSFUL tool execution that
        // returned an error envelope — the envelope's `status` is the error
        // channel, not the MCP protocol-level `isError` flag. (Reserve isError
        // for the SDK's own validation failures, which it raises before us.)
        return {
          content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        };
      },
    );
  }

  // Replace the SDK's `tools/list` handler (installed by the first registerTool
  // above) with the registry-derived list. Computed once per server instance —
  // the registry is immutable after boot.
  let advertised: AdvertisedTool[] | undefined;
  server.server.setRequestHandler(ListToolsRequestSchema, () => {
    clientListedTools = true;
    advertised ??= advertisedTools(registry, surface);
    return { tools: advertised };
  });

  return server;
}

/** Project our annotations onto the standard MCP set (custom hints stay internal). */
function toMcpAnnotations(
  title: string,
  a: import("./registry/types.ts").ToolAnnotations | undefined,
) {
  return {
    title,
    readOnlyHint: a?.readOnlyHint,
    destructiveHint: a?.destructiveHint,
    idempotentHint: a?.idempotentHint,
  };
}
