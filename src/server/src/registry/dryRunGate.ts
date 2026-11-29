/**
 * Server-side `dry_run` fail-closed gate.
 *
 * Why this exists: every tool's input is a plain `z.object(...)`, and Zod strips
 * keys a schema does not declare. So for a tool whose schema has no `dry_run`
 * field, a caller's `dry_run: true` was DROPPED during validation — at all three
 * dispatch sites (the SDK's own validator, `catalog_call`, code mode) — and the
 * bridge received a plain call and APPLIED IT FOR REAL. The C++ intercept
 * (`FMCPCommonUtils::IsBlockedFromDryRun`) never saw the flag, so it could only
 * ever protect raw-TCP callers.
 *
 * The gate closes that hole in one place: every tool that can change state and
 * does not natively declare `dry_run` gets
 *   1. an explicit optional `dry_run` field whose description says it is
 *      unsupported (so the flag survives validation and the schema is truthful),
 *   2. a handler wrapper that refuses `dry_run: true` with the closed-taxonomy
 *      `dry_run_unsupported` error BEFORE anything is sent to the editor, and
 *      otherwise strips the key so the wire payload is unchanged.
 *
 * Keyed on the SCHEMA, not on a hand-kept list, so it cannot drift: a mutator is
 * gated iff it lacks a native `dry_run`. `test/dry-run-gate.test.ts` pins that
 * the disclosure sets in `bridge/gates.ts` agree with it.
 */

import { z } from "zod";
import type { ToolDef } from "./types.ts";
import { envelopeError } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";

/** Plumbing domains: discovery/slicing meta-tools, not Unreal mutators.
 *  (`catalog_call` forwards to a real tool, which is itself gated.) */
const UNGATED_DOMAINS: ReadonlySet<string> = new Set(["core", "catalog", "code", "result"]);

/** True iff the tool's own schema declares `dry_run` (native support). */
export function hasNativeDryRun(def: ToolDef): boolean {
  return "dry_run" in def.input.shape;
}

/** True iff the gate applies: a state-changing tool with no native `dry_run`. */
export function needsDryRunGate(def: ToolDef): boolean {
  if (UNGATED_DOMAINS.has(def.domain)) return false;
  if (def.annotations?.readOnlyHint) return false;
  return !hasNativeDryRun(def);
}

const UNSUPPORTED_FIELD = z
  .boolean()
  .optional()
  .describe("NOT supported by this tool: true is refused with dry_run_unsupported (nothing is applied).");

/** Wrap one def with the gate (no-op for read-only / natively-supporting tools). */
export function withDryRunGate(def: ToolDef): ToolDef {
  if (!needsDryRunGate(def)) return def;
  const inner = def.handler;
  return {
    ...def,
    input: def.input.extend({ dry_run: UNSUPPORTED_FIELD }),
    annotations: { ...def.annotations, dryRunUnsupported: true },
    handler: (args, ctx) => {
      const { dry_run: dryRun, ...rest } = args as Record<string, unknown>;
      if (dryRun === true) {
        return envelopeError(`Tool '${def.name}' does not support dry_run`, {
          code: ErrorCode.DRY_RUN_UNSUPPORTED,
          hint:
            "Nothing was applied. This tool has no preview path — re-run without dry_run to " +
            "apply, or inspect the target with a read tool first. catalog_describe reports " +
            "dryRunUnsupported per tool.",
        });
      }
      return inner(rest as never, ctx);
    },
  };
}

/** Gate a whole domain's defs. */
export function withDryRunGates(defs: readonly ToolDef[]): ToolDef[] {
  return defs.map(withDryRunGate);
}
