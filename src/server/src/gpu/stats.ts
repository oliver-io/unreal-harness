/**
 * Pure statistics for GPU / frame timing samples (editor_gpu_sample, editor_gpu_compare).
 *
 * No I/O, no editor — every function here is unit-tested in test/gpu_stats.test.ts.
 *
 * The noise model, stated plainly because the A/B verdict depends on it:
 *
 *  - Frame times are NOT independent: a slow frame is usually next to slow frames (GPU clock
 *    ramps, streaming, temporal effects). The plain standard error s/sqrt(n) therefore
 *    understates the uncertainty of a mean. Within one run we use NON-OVERLAPPING BATCH MEANS:
 *    split the series into k contiguous batches (default 10), take each batch's mean, and use
 *    the spread of those k means — sd(batch means)/sqrt(k), df = k-1 — which absorbs
 *    correlation shorter than a batch. The reported SE is the larger of that and s/sqrt(n).
 *  - Within-run noise says nothing about drift BETWEEN runs (GPU boost/thermal state, other
 *    processes, shader/PSO compiles or streaming finishing between the A run and the B run).
 *    With two or more runs per side, the spread of the run means is measured
 *    (sd(run means)/sqrt(R), df = R-1) and the larger of that and the within-run SE is used.
 *    With one run per side that drift is invisible — the caller is told so.
 *  - The delta's 95% interval is delta ± t(df) · sqrt(se_a² + se_b²) with Welch–Satterthwaite
 *    df. "increase" / "decrease" only when the interval excludes 0; otherwise "inconclusive"
 *    (absence of evidence, not evidence of no difference). noise_ms is the half-width: the
 *    smallest difference this measurement could have told apart from zero.
 */

export interface Summary {
  n: number;
  mean: number;
  median: number;
  p95: number;
  min: number;
  max: number;
  stddev: number;
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return NaN;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** Sample variance (n - 1 denominator); NaN below two values. */
export function variance(values: readonly number[]): number {
  if (values.length < 2) return NaN;
  const m = mean(values);
  let ss = 0;
  for (const v of values) ss += (v - m) * (v - m);
  return ss / (values.length - 1);
}

export function stddev(values: readonly number[]): number {
  const v = variance(values);
  return Number.isNaN(v) ? NaN : Math.sqrt(v);
}

/**
 * Quantile of an ASCENDING-sorted array by linear interpolation between the two closest
 * ranks (Hyndman & Fan type 7 — numpy's and R's default): position (n-1)·q.
 */
export function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  if (q <= 0) return sorted[0]!;
  if (q >= 1) return sorted[sorted.length - 1]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac;
}

export function median(values: readonly number[]): number {
  return quantileSorted([...values].sort((a, b) => a - b), 0.5);
}

/** n, mean, median, p95, min, max, stddev — or null for an empty series. */
export function summarize(values: readonly number[]): Summary | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: values.length,
    mean: mean(values),
    median: quantileSorted(sorted, 0.5),
    p95: quantileSorted(sorted, 0.95),
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    stddev: values.length >= 2 ? stddev(values) : 0,
  };
}

/** Lag-1 autocorrelation (null below three values or for a constant series). */
export function lag1Autocorrelation(values: readonly number[]): number | null {
  if (values.length < 3) return null;
  const m = mean(values);
  let num = 0;
  let den = 0;
  for (let i = 0; i < values.length; i++) {
    const d = values[i]! - m;
    den += d * d;
    if (i > 0) num += d * (values[i - 1]! - m);
  }
  return den === 0 ? null : num / den;
}

export type SeMethod = "batch_means" | "iid" | "between_runs" | "insufficient";

export interface MeanError {
  /** Standard error of the mean, in the series' unit. Infinity when it cannot be estimated. */
  se: number;
  /** Degrees of freedom behind `se` (0 when insufficient). */
  df: number;
  method: SeMethod;
  /** s/sqrt(n) — what the SE would be if frames were independent. */
  iid_se: number;
  /** sd(batch means)/sqrt(k), when batch means were used. */
  batch_se?: number;
  batches?: number;
  lag1_autocorrelation: number | null;
}

/** Smallest series batch means are used for: two values per batch at the default 10 batches. */
export const MIN_VALUES_FOR_BATCHES = 20;

/**
 * Standard error of one run's mean (see the module comment). Batch means over `batches`
 * contiguous batches when the series has at least 2·batches values, else the iid formula.
 * The larger of the batch and iid figures is reported.
 */
export function standardErrorOfMean(values: readonly number[], batches = 10): MeanError {
  const n = values.length;
  const lag1 = lag1Autocorrelation(values);
  if (n < 2) {
    return { se: Infinity, df: 0, method: "insufficient", iid_se: Infinity, lag1_autocorrelation: lag1 };
  }
  const iid = stddev(values) / Math.sqrt(n);
  if (batches < 2 || n < 2 * batches) {
    return { se: iid, df: n - 1, method: "iid", iid_se: iid, lag1_autocorrelation: lag1 };
  }
  const size = Math.floor(n / batches);
  const means: number[] = [];
  for (let b = 0; b < batches; b++) {
    means.push(mean(values.slice(b * size, (b + 1) * size)));
  }
  const batchSe = stddev(means) / Math.sqrt(batches);
  if (batchSe >= iid) {
    return {
      se: batchSe,
      df: batches - 1,
      method: "batch_means",
      iid_se: iid,
      batch_se: batchSe,
      batches,
      lag1_autocorrelation: lag1,
    };
  }
  return { se: iid, df: n - 1, method: "iid", iid_se: iid, batch_se: batchSe, batches, lag1_autocorrelation: lag1 };
}

/** Two-sided 95% Student-t critical values, df 1..30; beyond that the normal 1.96 is used. */
const T95 = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131,
  2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

/** t(0.975, df). df below 1 (no estimate) gives Infinity; fractional df rounds DOWN (conservative). */
export function tCritical95(df: number): number {
  if (!(df >= 1)) return Infinity;
  const d = Math.floor(df);
  if (d <= 30) return T95[d - 1]!;
  if (d <= 40) return 2.021;
  if (d <= 60) return 2.0;
  if (d <= 120) return 1.98;
  return 1.96;
}

/** Welch–Satterthwaite degrees of freedom for the difference of two means. */
export function welchDf(seA: number, dfA: number, seB: number, dfB: number): number {
  const a = seA * seA;
  const b = seB * seB;
  if (!(dfA > 0) || !(dfB > 0)) return 0;
  const den = (a * a) / dfA + (b * b) / dfB;
  if (den === 0) return dfA + dfB;
  return ((a + b) * (a + b)) / den;
}

/** One side of a comparison: one or more runs of the same configuration. */
export interface SideEstimate {
  runs: number;
  /** Mean of the run means (each run weighs the same). */
  mean: number;
  /** Median of every value of every run pooled. */
  median: number;
  n: number;
  se: number;
  df: number;
  method: SeMethod;
  within_se: number;
  between_se: number | null;
  run_means: number[];
}

/** The estimate for one side from its runs (empty runs are ignored). Null when no run has data. */
export function estimateSide(runs: readonly (readonly number[])[], batches = 10): SideEstimate | null {
  const used = runs.filter((r) => r.length > 0);
  if (used.length === 0) return null;
  const runMeans = used.map((r) => mean(r));
  const errs = used.map((r) => standardErrorOfMean(r, batches));
  const R = used.length;
  // Within-run SE of the mean of run means: sqrt(sum se_i^2) / R.
  let sumSq = 0;
  let sumDf = 0;
  for (const e of errs) {
    sumSq += e.se * e.se;
    sumDf += e.df;
  }
  const withinSe = Math.sqrt(sumSq) / R;
  const withinMethod: SeMethod = errs.every((e) => e.method === "batch_means")
    ? "batch_means"
    : errs.some((e) => e.method === "insufficient")
      ? "insufficient"
      : "iid";
  let se = withinSe;
  let df = sumDf;
  let method: SeMethod = withinMethod;
  let betweenSe: number | null = null;
  if (R >= 2) {
    betweenSe = stddev(runMeans) / Math.sqrt(R);
    if (betweenSe > withinSe || !Number.isFinite(withinSe)) {
      se = betweenSe;
      df = R - 1;
      method = "between_runs";
    }
  }
  const pooled = used.flat();
  return {
    runs: R,
    mean: mean(runMeans),
    median: median(pooled),
    n: pooled.length,
    se,
    df,
    method,
    within_se: withinSe,
    between_se: betweenSe,
    run_means: runMeans,
  };
}

export type Verdict = "increase" | "decrease" | "inconclusive" | "no_data";

export interface MetricComparison {
  baseline: SideEstimate | null;
  candidate: SideEstimate | null;
  /** candidate mean − baseline mean. */
  delta: number;
  /** delta as a percentage of the baseline mean (null when the baseline mean is 0). */
  delta_pct: number | null;
  /** candidate median − baseline median (robust to outlier frames; no interval). */
  median_delta: number;
  se: number;
  df: number;
  /** Half-width of the 95% interval: differences smaller than this are not distinguishable. */
  noise: number;
  ci95: [number, number];
  verdict: Verdict;
}

/** Compare one metric between two sides, each one or more runs (see the module comment). */
export function compareRuns(
  baselineRuns: readonly (readonly number[])[],
  candidateRuns: readonly (readonly number[])[],
  batches = 10,
): MetricComparison {
  const a = estimateSide(baselineRuns, batches);
  const b = estimateSide(candidateRuns, batches);
  if (!a || !b) {
    return {
      baseline: a,
      candidate: b,
      delta: NaN,
      delta_pct: null,
      median_delta: NaN,
      se: NaN,
      df: 0,
      noise: NaN,
      ci95: [NaN, NaN],
      verdict: "no_data",
    };
  }
  const delta = b.mean - a.mean;
  const se = Math.sqrt(a.se * a.se + b.se * b.se);
  const df = welchDf(a.se, a.df, b.se, b.df);
  const noise = tCritical95(df) * se;
  const lo = delta - noise;
  const hi = delta + noise;
  const verdict: Verdict = Number.isFinite(noise) && lo > 0 ? "increase" : Number.isFinite(noise) && hi < 0 ? "decrease" : "inconclusive";
  return {
    baseline: a,
    candidate: b,
    delta,
    delta_pct: a.mean !== 0 ? (delta / a.mean) * 100 : null,
    median_delta: b.median - a.median,
    se,
    df,
    noise,
    ci95: [lo, hi],
    verdict,
  };
}

/** Round for display (3 decimals); non-finite numbers become null so JSON stays valid. */
export function round3(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 1000) / 1000;
}
