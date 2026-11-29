/**
 * Strict tool-argument validation — the ONE gate every dispatch site goes through
 * (a direct MCP `tools/call`, `catalog_call`, and code mode's `unreal.<tool>()`).
 *
 * Why this exists: every tool's input is a plain `z.object(...)`, and Zod's default
 * for an object is to STRIP keys the schema does not declare. A misspelled or
 * guessed parameter therefore vanished during validation and the tool ran with its
 * defaults — `asset_save { asset_path: "…" }` (the real key is `asset_paths`)
 * became "no paths given" and saved every dirty package, an unsaved level included.
 *
 * The rule now: an argument key the tool's schema does not declare is a hard
 * `invalid_params` error, raised BEFORE the handler runs (nothing reaches the
 * editor). The error names each unknown key and the closest declared key(s).
 * Type mismatches and missing required parameters fail the same way.
 *
 * Strictness is recursive: it applies to nested objects (a vector, a per-item spec
 * in an array) as well as the top level.
 *
 * Declaring an open-ended object. A tool that legitimately accepts arbitrary keys
 * (a property bag forwarded to the engine) must say so in its schema — there is no
 * implicit leniency:
 *   - `z.record(z.string(), z.unknown())`  — a free-form map,
 *   - `z.object({...}).passthrough()`      — known keys plus anything else,
 *   - `z.unknown()` / `z.any()`            — an opaque value.
 * Anything else is closed.
 */

import { z } from "zod";
import type { ToolDef } from "./types.ts";
import { applyAliases } from "./aliases.ts";
import { type Envelope, isRecord } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";

/** One argument key the schema does not declare. */
export interface UnknownParam {
  /** Dotted path of the unknown key, e.g. `asset_path` or `images[0].setings`. */
  path: string;
  /** The unknown key itself (last path segment). */
  key: string;
  /** Closest declared keys at that level, best first (may be empty). */
  suggestions: string[];
  /** Every key the schema declares at that level. */
  valid: string[];
}

export type Validation =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; error: Envelope };

// ── edit distance ────────────────────────────────────────────────────────────

/** Levenshtein distance (insert / delete / substitute, each cost 1). */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/**
 * Declared keys close enough to `key` to be worth suggesting, best first (max 3).
 * "Close" = within a third of the key's length in edits (minimum 2), or one name
 * containing the other (`path` ↔ `asset_path`).
 */
export function closestKeys(key: string, candidates: readonly string[]): string[] {
  const k = key.toLowerCase();
  const budget = Math.max(2, Math.floor(k.length / 3));
  const scored: { name: string; score: number }[] = [];
  for (const name of candidates) {
    const n = name.toLowerCase();
    const dist = editDistance(k, n);
    const contains = k.length >= 3 && n.length >= 3 && (n.includes(k) || k.includes(n));
    if (dist <= budget) scored.push({ name, score: dist });
    else if (contains) scored.push({ name, score: budget + 1 });
  }
  return scored
    .sort((x, y) => x.score - y.score || x.name.localeCompare(y.name))
    .slice(0, 3)
    .map((s) => s.name);
}

// ── unknown-key walk ─────────────────────────────────────────────────────────

type AnyDef = { typeName?: string } & Record<string, unknown>;

const defOf = (schema: z.ZodTypeAny): AnyDef => (schema as unknown as { _def: AnyDef })._def;

/** True when a ZodObject explicitly accepts keys beyond its declared shape. */
function isOpenObject(def: AnyDef): boolean {
  if (def.unknownKeys === "passthrough") return true;
  const catchall = def.catchall as z.ZodTypeAny | undefined;
  return !!catchall && defOf(catchall).typeName !== z.ZodFirstPartyTypeKind.ZodNever;
}

/**
 * Walk `value` alongside `schema` and collect every object key the schema does not
 * declare. Pure; never throws. Values of the wrong type are skipped here (the
 * subsequent `safeParse` reports those).
 */
export function findUnknownParams(
  schema: z.ZodTypeAny,
  value: unknown,
  path = "",
): UnknownParam[] {
  if (value === undefined || value === null) return [];
  const def = defOf(schema);
  const K = z.ZodFirstPartyTypeKind;

  switch (def.typeName) {
    case K.ZodObject: {
      if (!isRecord(value)) return [];
      const shape = (schema as z.ZodObject<z.ZodRawShape>).shape;
      const valid = Object.keys(shape);
      const open = isOpenObject(def);
      const out: UnknownParam[] = [];
      for (const [key, child] of Object.entries(value)) {
        const here = path ? `${path}.${key}` : key;
        const field = shape[key];
        if (field) out.push(...findUnknownParams(field, child, here));
        else if (!open) out.push({ path: here, key, suggestions: closestKeys(key, valid), valid });
      }
      return out;
    }
    case K.ZodOptional:
    case K.ZodNullable:
    case K.ZodDefault:
    case K.ZodCatch:
    case K.ZodReadonly:
      return findUnknownParams(def.innerType as z.ZodTypeAny, value, path);
    case K.ZodBranded:
      return findUnknownParams(def.type as z.ZodTypeAny, value, path);
    case K.ZodEffects:
      return findUnknownParams(def.schema as z.ZodTypeAny, value, path);
    case K.ZodPipeline:
      return findUnknownParams(def.in as z.ZodTypeAny, value, path);
    case K.ZodLazy:
      return findUnknownParams((def.getter as () => z.ZodTypeAny)(), value, path);
    case K.ZodArray: {
      if (!Array.isArray(value)) return [];
      const item = def.type as z.ZodTypeAny;
      return value.flatMap((v, i) => findUnknownParams(item, v, `${path}[${i}]`));
    }
    case K.ZodTuple: {
      if (!Array.isArray(value)) return [];
      const items = def.items as z.ZodTypeAny[];
      return value.flatMap((v, i) =>
        items[i] ? findUnknownParams(items[i]!, v, `${path}[${i}]`) : [],
      );
    }
    case K.ZodRecord: {
      if (!isRecord(value)) return [];
      const valueType = def.valueType as z.ZodTypeAny;
      return Object.entries(value).flatMap(([k, v]) =>
        findUnknownParams(valueType, v, path ? `${path}.${k}` : k),
      );
    }
    case K.ZodUnion:
    case K.ZodDiscriminatedUnion: {
      // Judge the value against the alternative(s) it actually satisfies. If any
      // matching alternative declares every key, the value is fine.
      const options = [...(def.options as Iterable<z.ZodTypeAny>)];
      let first: UnknownParam[] | undefined;
      for (const option of options) {
        if (!option.safeParse(value).success) continue;
        const found = findUnknownParams(option, value, path);
        if (found.length === 0) return [];
        first ??= found;
      }
      return first ?? [];
    }
    default:
      return []; // scalars, unknown/any, intersections, maps, sets
  }
}

// ── the gate ─────────────────────────────────────────────────────────────────

function invalidParams(message: string, result: Record<string, unknown>): Envelope {
  return {
    status: "error",
    error: message,
    error_code: ErrorCode.INVALID_PARAMS,
    error_hint:
      "Nothing was sent to the editor. Call catalog_describe with this tool's name for its " +
      "exact parameters.",
    result,
  };
}

function describeUnknown(u: UnknownParam): string {
  const hint =
    u.suggestions.length > 0
      ? ` — did you mean ${u.suggestions.map((s) => `'${s}'`).join(" or ")}?`
      : "";
  return `'${u.path}'${hint}`;
}

function describeIssue(issue: z.ZodIssue): string {
  const where = issue.path
    .map((p, i) => (typeof p === "number" ? `[${p}]` : i === 0 ? p : `.${p}`))
    .join("");
  if (issue.code === "invalid_type" && issue.received === "undefined") {
    return `missing required parameter '${where}' (expected ${issue.expected})`;
  }
  return where ? `'${where}': ${issue.message}` : issue.message;
}

/**
 * Validate raw call arguments against a tool's registry schema and return the
 * arguments the handler should receive (defaults applied, concept aliases folded
 * onto their canonical key). On any unknown key, type mismatch or missing
 * required parameter, returns an `invalid_params` error envelope instead.
 */
export function validateToolArgs(def: ToolDef, raw: unknown): Validation {
  const input = raw === undefined || raw === null ? {} : raw;
  if (!isRecord(input)) {
    return {
      ok: false,
      error: invalidParams(
        `Invalid arguments for tool '${def.name}': expected a JSON object of parameters.`,
        { tool: def.name },
      ),
    };
  }

  const valid = Object.keys(def.input.shape);
  const unknown = findUnknownParams(def.input, input);
  if (unknown.length > 0) {
    const plural = unknown.length > 1 ? "s" : "";
    const accepted =
      valid.length > 0 ? `Valid parameters: ${valid.join(", ")}.` : "This tool takes no parameters.";
    return {
      ok: false,
      error: invalidParams(
        `Unknown parameter${plural} for tool '${def.name}': ` +
          `${unknown.map(describeUnknown).join("; ")}. ${accepted} The call was rejected.`,
        {
          tool: def.name,
          unknown_params: unknown.map((u) => ({
            path: u.path,
            suggestions: u.suggestions,
          })),
          valid_params: valid,
        },
      ),
    };
  }

  const parsed = def.input.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(describeIssue);
    return {
      ok: false,
      error: invalidParams(
        `Invalid arguments for tool '${def.name}': ${issues.join("; ")}. The call was rejected.`,
        { tool: def.name, issues, valid_params: valid },
      ),
    };
  }

  return {
    ok: true,
    args: applyAliases(parsed.data as Record<string, unknown>, def.aliases),
  };
}
