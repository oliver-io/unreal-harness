/**
 * editor_gpu_compare — A/B of stored editor_gpu_sample runs. Pure; the noise model is in
 * stats.ts (module comment) and is repeated, short, in every result so the caller reads it
 * next to the numbers.
 */

import { compareRuns, round3, type MetricComparison } from "./stats.ts";
import { SERIES_METRICS, type StoredSample } from "./sample.ts";

export const NOISE_MODEL =
  "Per side, each run's mean has a standard error from non-overlapping batch means (10 contiguous " +
  "batches; absorbs frame-to-frame correlation) or s/sqrt(n), whichever is larger. With 2+ runs per side " +
  "the spread of the run means (run-to-run drift) is measured too and the larger SE is used. delta = " +
  "candidate mean − baseline mean; ci95 = delta ± t(Welch df)·sqrt(se_b² + se_c²); noise_ms = that " +
  "half-width. verdict is increase/decrease only when ci95 excludes 0, else inconclusive.";

export const DOES_NOT_PROVE = [
  "With ONE run per side the interval covers frame-to-frame noise only, not drift between the runs (GPU clock/thermal state, other processes, streaming or compiles settling between A and B). Interleave runs (A, B, A, B — 2+ per side) so drift is measured.",
  "A real difference between the runs is not proof the change caused it: anything else that differed between them (camera, time of day, AI, particles, LOD/streaming state, editor viewports) is confounded. Same pose, same map state, interleaved runs.",
  "inconclusive means this measurement could not tell the two apart at its noise level (noise_ms) — not that they cost the same. More frames or more runs shrink the noise.",
  "Pass timings are exclusive GPU stat times on graphics queue 0; async-compute work overlaps it, so passes do not sum to gpu_ms. A change can move cost between passes with no total change.",
  "GPU timings are the GPU's whole frame: every viewport drawn that frame (PIE plus realtime level viewports) is included.",
];

export interface CompareRow {
  metric: string;
  baseline_mean: number | null;
  candidate_mean: number | null;
  delta: number | null;
  delta_pct: number | null;
  median_delta: number | null;
  ci95: [number | null, number | null];
  noise_ms: number | null;
  se: number | null;
  df: number | null;
  noise_method: string;
  baseline_runs: number;
  candidate_runs: number;
  baseline_n: number;
  candidate_n: number;
  verdict: string;
  /**
   * Pass rows only, when non-zero: runs that HAD a pass breakdown but in which this pass never
   * reported (no CSV column, or all zero) — counted as 0 ms over that run's GPU frames (GAP-130).
   */
  absent_runs?: { baseline: number; candidate: number };
}

/**
 * One side's per-run series of pass `p`. A run WITH a pass breakdown in which `p` did not report
 * (the CSV never got a `GPU/p` column, or it was 0 on every frame — gpuPassSeries drops both) ran
 * the pass for 0 ms: it contributes a zero series as long as its other pass series (its GPU frame
 * count), so the side's mean is over all its runs and a pass that disappears in the candidate reads
 * as a decrease to 0, not as missing data. A run with NO pass breakdown (not requested, CSV busy
 * or failed) has no information about `p` and contributes nothing (GAP-130).
 */
export function passRuns(side: readonly StoredSample[], p: string): { runs: number[][]; absent: number } {
  let absent = 0;
  const runs = side.map((s) => {
    const own = s.passes[p];
    if (own && own.length) return own;
    const frames = Object.values(s.passes).find((v) => v.length > 0)?.length ?? 0;
    if (frames === 0) return [];
    absent++;
    return new Array<number>(frames).fill(0);
  });
  return { runs, absent };
}

function row(metric: string, c: MetricComparison): CompareRow {
  const methods = [c.baseline?.method, c.candidate?.method].filter(Boolean);
  return {
    metric,
    baseline_mean: c.baseline ? round3(c.baseline.mean) : null,
    candidate_mean: c.candidate ? round3(c.candidate.mean) : null,
    delta: round3(c.delta),
    delta_pct: c.delta_pct === null ? null : round3(c.delta_pct),
    median_delta: round3(c.median_delta),
    ci95: [round3(c.ci95[0]), round3(c.ci95[1])],
    noise_ms: round3(c.noise),
    se: round3(c.se),
    df: Number.isFinite(c.df) ? Math.round(c.df * 10) / 10 : null,
    noise_method: [...new Set(methods)].join("+") || "none",
    baseline_runs: c.baseline?.runs ?? 0,
    candidate_runs: c.candidate?.runs ?? 0,
    baseline_n: c.baseline?.n ?? 0,
    candidate_n: c.candidate?.n ?? 0,
    verdict:
      c.verdict === "no_data"
        ? !c.baseline && !c.candidate
          ? "no_data"
          : !c.baseline
            ? "missing_in_baseline"
            : "missing_in_candidate"
        : c.verdict,
  };
}

/** Why the two sides may not be comparable (each a sentence); empty when nothing differs. */
export function comparabilityWarnings(baseline: StoredSample[], candidate: StoredSample[]): string[] {
  const w: string[] = [];
  const all = [...baseline, ...candidate];
  const uniq = (xs: string[]) => [...new Set(xs)];
  const res = uniq(all.map((s) => (s.render_resolution ? `${s.render_resolution.x}x${s.render_resolution.y}` : "unknown")));
  if (res.length > 1) w.push(`Render resolutions differ across the runs (${res.join(", ")}): GPU time scales with pixels.`);
  const modes = uniq(all.map((s) => s.mode));
  if (modes.length > 1) w.push(`Some runs are in PIE and some in the editor viewport (${modes.join(", ")}): different scenes and viewports.`);
  const rhis = uniq(all.map((s) => s.rhi_name));
  if (rhis.length > 1) w.push(`Different RHIs across the runs (${rhis.join(", ")}).`);
  const poses = uniq(all.map((s) => (s.pose ? JSON.stringify(s.pose) : "none")));
  if (poses.length > 1) w.push("The runs were not all taken at the same pose (or some without one): the camera view differs.");
  const breakdown = uniq(all.map((s) => String(s.pass_breakdown)));
  if (breakdown.length > 1) {
    w.push("Some runs captured the pass breakdown and some did not: the CSV capture adds CPU overhead, so CPU-side numbers are not like for like.");
  }
  const shared = baseline.filter((b) => candidate.some((c) => c.sample_id === b.sample_id));
  if (shared.length) w.push(`The same sample is on both sides (${shared.map((s) => s.sample_id).join(", ")}).`);
  return w;
}

/**
 * The comparison: every frame metric, then every GPU pass present in any run (largest |delta|
 * first; a pass absent from a run that has a breakdown counts as 0 ms there — passRuns).
 */
export function compareSamples(baseline: StoredSample[], candidate: StoredSample[]): Record<string, unknown> {
  // Keyed by metric name — the same shape as editor_gpu_sample's `metrics` (GAP-127). Passes stay
  // an ordered list in both tools: their order (largest mean / largest |delta| first) is the point.
  const metrics: Record<string, CompareRow> = {};
  for (const m of SERIES_METRICS) {
    metrics[m] = row(
      m,
      compareRuns(
        baseline.map((s) => s.series[m]),
        candidate.map((s) => s.series[m]),
      ),
    );
  }
  const passNames = new Set<string>();
  for (const s of [...baseline, ...candidate]) for (const p of Object.keys(s.passes)) passNames.add(p);
  const passes = [...passNames]
    .map((p) => {
      const b = passRuns(baseline, p);
      const c = passRuns(candidate, p);
      const r: CompareRow = row(p, compareRuns(b.runs, c.runs));
      if (b.absent || c.absent) r.absent_runs = { baseline: b.absent, candidate: c.absent };
      return r;
    })
    .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0));
  const side = (xs: StoredSample[]) => ({
    sample_ids: xs.map((s) => s.sample_id),
    labels: [...new Set(xs.map((s) => s.label).filter(Boolean))],
    runs: xs.length,
  });
  const warnings = comparabilityWarnings(baseline, candidate);
  const anyPasses = baseline.some((s) => Object.keys(s.passes).length) && candidate.some((s) => Object.keys(s.passes).length);
  if (!anyPasses) warnings.push("No pass breakdown on one or both sides: only the frame metrics are compared.");
  if (baseline.length < 2 || candidate.length < 2) {
    warnings.push(
      "One run on at least one side: run-to-run drift is not measured, so the interval is optimistic. Interleave 2+ runs per side for a verdict you can rely on.",
    );
  }
  return {
    baseline: side(baseline),
    candidate: side(candidate),
    comparable: comparabilityWarnings(baseline, candidate).length === 0,
    metrics,
    passes,
    warnings,
    noise_model: NOISE_MODEL,
    does_not_prove: DOES_NOT_PROVE,
  };
}
