/**
 * GPU profiling — editor_gpu_sample / editor_gpu_compare / editor_perf_snapshot last_frame.
 * Pinned without an editor:
 *
 *   1. the statistics (gpu/stats.ts): mean / median / p95 (type-7 quantiles), batch-means
 *      standard error vs the iid one on correlated data, t critical values, Welch df, and the
 *      A/B verdict — a real shift is found, equal distributions stay inconclusive, run-to-run
 *      drift widens the interval;
 *   2. the CSV profiler parser (gpu/csv.ts): header / rows / trailing header / metadata,
 *      gzip, GPU/* pass extraction;
 *   3. result building and warnings (gpu/sample.ts), the comparison (gpu/compare.ts);
 *   4. the tools over a fake bridge: the protocol gate, pose handling through
 *      pie_capture_from_pose, the start → read polling, the CSV read, the store, compare;
 *   5. the C++ source contract (read, not compiled): dispatch key, protocol 10, the CSV
 *      capture never touches someone else's capture and restores the cvar, files ≤ 600 lines.
 *
 * The real measurement needs a live editor: tests/integration/test_gpu_profile.py and the
 * LIVE CHECK in docs/BUGS.md GAP-123.
 */

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildRegistry } from "../src/register.ts";
import { validateToolArgs } from "../src/registry/validate.ts";
import type { ToolContext, ToolDef } from "../src/registry/types.ts";
import type { Envelope } from "../src/bridge/envelope.ts";
import { PLUGIN_PROTOCOL } from "../src/domains/_shared.ts";
import { __gpuTest } from "../src/domains/editor_gpu.ts";
import {
  compareRuns,
  estimateSide,
  lag1Autocorrelation,
  median,
  quantileSorted,
  round3,
  standardErrorOfMean,
  summarize,
  tCritical95,
  welchDf,
} from "../src/gpu/stats.ts";
import { decodeCsvBytes, gpuPassSeries, parseCsvProfile, videoMemory } from "../src/gpu/csv.ts";
import {
  clearSampleStore,
  getSample,
  passTable,
  sampleWarnings,
  storeSample,
  toStoredSample,
  MAX_STORED_SAMPLES,
  type StoredSample,
} from "../src/gpu/sample.ts";
import { compareSamples, comparabilityWarnings } from "../src/gpu/compare.ts";
import { covers } from "./harness/coverage.ts";

const registry = buildRegistry();
const PLUGIN = join(import.meta.dir, "../../Plugin/UnrealMCP/Source/UnrealMCP");
const read = (...parts: string[]) => readFileSync(join(PLUGIN, ...parts), "utf8");
/** Code only: comments dropped, so prose is never matched. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** Deterministic PRNG (mulberry32) + Box–Muller normals. */
function rng(seed: number) {
  let s = seed >>> 0;
  const uniform = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const normal = () => {
    const u = Math.max(uniform(), 1e-12);
    const v = uniform();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  return { uniform, normal };
}
const normals = (seed: number, n: number, mu: number, sd: number) => {
  const r = rng(seed);
  return Array.from({ length: n }, () => mu + sd * r.normal());
};
/** AR(1): x_t = mu + phi (x_{t-1} - mu) + e_t — strongly correlated frames. */
const ar1 = (seed: number, n: number, mu: number, phi: number, sd: number) => {
  const r = rng(seed);
  const out: number[] = [];
  let x = mu;
  for (let i = 0; i < n; i++) {
    x = mu + phi * (x - mu) + sd * r.normal();
    out.push(x);
  }
  return out;
};

// ── 1. statistics ────────────────────────────────────────────────────────────

describe("gpu stats", () => {
  test("summary: mean, type-7 median / p95, min, max, stddev", () => {
    const s = summarize([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])!;
    expect(s.n).toBe(10);
    expect(s.mean).toBe(5.5);
    expect(s.median).toBe(5.5);
    expect(s.p95).toBeCloseTo(9.55, 10); // (n-1)*0.95 = 8.55 → 9 + 0.55
    expect(s.min).toBe(1);
    expect(s.max).toBe(10);
    expect(s.stddev).toBeCloseTo(3.02765, 4);
    expect(summarize([])).toBeNull();
    expect(summarize([4])!.stddev).toBe(0);
    expect(quantileSorted([1, 2], 0)).toBe(1);
    expect(quantileSorted([1, 2], 1)).toBe(2);
    expect(median([3, 1, 2])).toBe(2);
  });

  test("order does not matter for the summary", () => {
    const a = summarize([5, 1, 9, 3])!;
    const b = summarize([1, 3, 5, 9])!;
    expect(a).toEqual(b);
  });

  test("t critical values and Welch df", () => {
    expect(tCritical95(1)).toBe(12.706);
    expect(tCritical95(9)).toBe(2.262);
    expect(tCritical95(9.8)).toBe(2.262); // fractional df rounds down (conservative)
    expect(tCritical95(1000)).toBe(1.96);
    expect(tCritical95(0)).toBe(Infinity);
    // Equal SEs and dfs: df = 2·df.
    expect(welchDf(1, 9, 1, 9)).toBeCloseTo(18, 10);
    // One side dominates: df → that side's df.
    expect(welchDf(10, 4, 0.001, 100)).toBeCloseTo(4, 3);
    expect(welchDf(1, 0, 1, 5)).toBe(0);
  });

  test("standard error: iid below 20 values, batch means at 20+, never below iid", () => {
    const small = normals(1, 15, 10, 1);
    const e1 = standardErrorOfMean(small);
    expect(e1.method).toBe("iid");
    expect(e1.df).toBe(14);
    expect(e1.se).toBeCloseTo(e1.iid_se, 12);

    const one = standardErrorOfMean([5]);
    expect(one.method).toBe("insufficient");
    expect(one.se).toBe(Infinity);

    const flat = standardErrorOfMean(Array(40).fill(7));
    expect(flat.se).toBe(0);

    for (const seed of [2, 3, 4]) {
      const e = standardErrorOfMean(normals(seed, 400, 10, 1));
      expect(e.se).toBeGreaterThanOrEqual(e.iid_se);
    }
  });

  test("correlated frames: batch means report a larger SE than s/sqrt(n)", () => {
    const series = ar1(7, 600, 10, 0.95, 0.3);
    expect(lag1Autocorrelation(series)!).toBeGreaterThan(0.8);
    const e = standardErrorOfMean(series);
    expect(e.method).toBe("batch_means");
    expect(e.df).toBe(9);
    // For phi = 0.95 the true variance inflation of the mean is ~ (1+phi)/(1-phi) = 39 (×6 on the SE).
    expect(e.se).toBeGreaterThan(e.iid_se * 2.5);
  });

  test("A/B: a real 1 ms shift is found and its interval contains 1", () => {
    const c = compareRuns([normals(11, 300, 10, 0.5)], [normals(12, 300, 11, 0.5)]);
    expect(c.verdict).toBe("increase");
    expect(c.ci95[0]).toBeLessThan(1);
    expect(c.ci95[1]).toBeGreaterThan(1);
    expect(c.delta).toBeCloseTo(1, 0);
    expect(c.delta_pct!).toBeCloseTo(10, -1);
    const d = compareRuns([normals(13, 300, 11, 0.5)], [normals(14, 300, 10, 0.5)]);
    expect(d.verdict).toBe("decrease");
  });

  test("A/B: the same distribution stays inconclusive (no false positives over 40 seeded trials)", () => {
    let falsePositives = 0;
    for (let seed = 100; seed < 140; seed++) {
      const c = compareRuns([normals(seed, 200, 10, 1)], [normals(seed + 1000, 200, 10, 1)]);
      if (c.verdict !== "inconclusive") falsePositives++;
      expect(c.noise).toBeGreaterThan(0);
    }
    // 95% intervals: ~2 of 40 expected by chance; more than 6 would mean the noise is understated.
    expect(falsePositives).toBeLessThanOrEqual(6);
  });

  test("A/B: correlated noise is not mistaken for a difference", () => {
    let falsePositives = 0;
    for (let seed = 200; seed < 230; seed++) {
      const c = compareRuns([ar1(seed, 300, 10, 0.9, 0.3)], [ar1(seed + 500, 300, 10, 0.9, 0.3)]);
      if (c.verdict !== "inconclusive") falsePositives++;
    }
    expect(falsePositives).toBeLessThanOrEqual(6);
  });

  test("run-to-run drift: between-run spread widens the interval (2+ runs per side)", () => {
    // Very quiet runs whose MEANS drift by ±0.4 ms: within-run noise alone would call 0.2 ms real.
    const quiet = (seed: number, mu: number) => normals(seed, 200, mu, 0.05);
    const single = compareRuns([quiet(1, 10.0)], [quiet(2, 10.2)]);
    expect(single.verdict).toBe("increase"); // one run each: drift is invisible — the documented limit
    const multi = compareRuns([quiet(3, 10.0), quiet(4, 10.8)], [quiet(5, 10.2), quiet(6, 11.0)]);
    expect(multi.baseline!.method).toBe("between_runs");
    expect(multi.verdict).toBe("inconclusive");
    expect(multi.noise).toBeGreaterThan(single.noise * 10);
  });

  test("estimateSide: mean of run means, pooled median, empty runs ignored, null without data", () => {
    const s = estimateSide([[1, 1, 1], [3, 3, 3, 3, 3, 3], []])!;
    expect(s.runs).toBe(2);
    expect(s.mean).toBe(2); // each run weighs the same
    expect(s.median).toBe(3);
    expect(estimateSide([[], []])).toBeNull();
    const c = compareRuns([[]], [[1, 2, 3]]);
    expect(c.verdict).toBe("no_data");
  });

  test("round3 keeps JSON valid", () => {
    expect(round3(1.23456)).toBe(1.235);
    expect(round3(NaN)).toBeNull();
    expect(round3(Infinity)).toBeNull();
  });
});

// ── 2. CSV profiler files ────────────────────────────────────────────────────

const CSV_TEXT = [
  "EVENTS,FrameTime,GPU/BasePass,GPU/ShadowDepths,GPU/Unaccounted,GPU/Nanite,RHI/DrawCalls",
  ",16.6,0,0,0,0,1200",
  "Some.Event;Another,16.7,2.5,1.0,0.5,0,1210",
  ",16.5,2.7,1.1,0.4,0,1205",
  ",16.8,2.6,0.9,0.6,0,1199",
  "EVENTS,FrameTime,GPU/BasePass,GPU/ShadowDepths,GPU/Unaccounted,GPU/Nanite,RHI/DrawCalls",
  "[HasHeaderRowAtEnd],1,[Platform],Windows,[Commandline],-game,-foo=a,b",
  "",
].join("\n");

describe("CSV profiler parser", () => {
  test("header, rows, trailing header, metadata (Commandline keeps its commas)", () => {
    const cap = parseCsvProfile(CSV_TEXT);
    expect(cap.columns).toEqual(["FrameTime", "GPU/BasePass", "GPU/ShadowDepths", "GPU/Unaccounted", "GPU/Nanite", "RHI/DrawCalls"]);
    expect(cap.rows.length).toBe(4);
    expect(cap.rows[1]).toEqual([16.7, 2.5, 1.0, 0.5, 0, 1210]);
    expect(cap.metadata.HasHeaderRowAtEnd).toBe("1");
    expect(cap.metadata.Platform).toBe("Windows");
    expect(cap.metadata.Commandline).toBe("-game,-foo=a,b");
  });

  test("CRLF and gzip", () => {
    const crlf = parseCsvProfile(CSV_TEXT.replace(/\n/g, "\r\n"));
    expect(crlf.rows.length).toBe(4);
    const gz = decodeCsvBytes(gzipSync(Buffer.from(CSV_TEXT)));
    expect(gz).toBe(CSV_TEXT);
    expect(decodeCsvBytes(Buffer.from(CSV_TEXT))).toBe(CSV_TEXT);
  });

  test("video memory: budget, used and MB over budget from the GPUMem columns; frames without a budget dropped", () => {
    const cap = parseCsvProfile(
      [
        "EVENTS,FrameTime,GPUMem/LocalBudgetMB,GPUMem/LocalUsedMB",
        ",16,0,0",
        ",16,7000,7600",
        ",16,7100,7600",
        ",16,7200,7100",
        "EVENTS,FrameTime,GPUMem/LocalBudgetMB,GPUMem/LocalUsedMB",
        "",
      ].join("\n"),
    );
    expect(videoMemory(cap)).toEqual({
      frames: 3,
      budget_mb: { min: 7000, median: 7100, max: 7200 },
      used_mb: { min: 7100, median: 7600, max: 7600 },
      over_budget_mb: { min: 0, median: 500, max: 600, last: 0 },
      over_budget_frames: 2,
    });
    expect(videoMemory(parseCsvProfile(CSV_TEXT))).toBeNull();
    const w = sampleWarnings(rawSample(), { video_memory: videoMemory(cap)! });
    expect(w.some((x) => /over the OS budget in 2 of 3 frames \(median 500 MB, max 600 MB over\)/.test(x))).toBe(true);
  });

  test("GPU passes: frames without GPU data dropped, all-zero passes listed", () => {
    const s = gpuPassSeries(parseCsvProfile(CSV_TEXT));
    expect(s.rows).toBe(4);
    expect(s.rows_with_gpu).toBe(3);
    expect(s.gpu_columns).toBe(4);
    expect(Object.keys(s.passes).sort()).toEqual(["BasePass", "ShadowDepths", "Unaccounted"]);
    expect(s.passes.BasePass).toEqual([2.5, 2.7, 2.6]);
    expect(s.zero_passes).toEqual(["Nanite"]);
  });

  test("columns appended mid-capture: the trailing header wins, rows align from the start (GAP-126)", () => {
    const grown = [
      "EVENTS,FrameTime,GPU/BasePass",
      ",16,2",
      ",17,3,999",
      ",18,4,888,7",
      "EVENTS,FrameTime,GPU/BasePass,Late/A,GPU/Late",
      "[HasHeaderRowAtEnd],1",
    ].join(String.fromCharCode(10));
    const cap = parseCsvProfile(grown);
    expect(cap.columns).toEqual(["FrameTime", "GPU/BasePass", "Late/A", "GPU/Late"]);
    expect(cap.rows).toEqual([
      [16, 2, 0, 0],
      [17, 3, 999, 0],
      [18, 4, 888, 7],
    ]);
    expect(gpuPassSeries(cap).passes.BasePass).toEqual([2, 3, 4]);
  });

  test("no header → a clear error", () => {
    expect(() => parseCsvProfile("FrameTime,1\n2,3")).toThrow(/EVENTS header/);
    expect(() => parseCsvProfile("\n\n")).toThrow(/empty/);
  });
});

// ── 3. results, warnings, comparison ─────────────────────────────────────────

function rawSample(over: Record<string, unknown> = {}, ctxOver: Record<string, unknown> = {}): Record<string, unknown> {
  const ctx = {
    pie_active: true,
    rhi_name: "D3D12",
    adapter_name: "GPU",
    gpu_timestamps_supported: true,
    vsync: 0,
    max_fps: 0,
    fixed_time_step: false,
    realtime_level_viewports: 0,
    shader_jobs_remaining: 0,
    pso_precache_requests: 0,
    game_viewport_size: { x: 1280, y: 720 },
    unattended: { enabled: true, throttle: { throttled: false } },
    pie_window: { minimized: false },
    ...ctxOver,
  };
  return {
    sample_id: "gpu_a",
    label: "A",
    state: "done",
    finished: true,
    warmup_frames: 60,
    pass_breakdown_requested: false,
    gpu_frames: 50,
    gpu_disjoint: 0,
    render_resolution: { x: 1280, y: 720 },
    render_resolution_first: { x: 1280, y: 720 },
    render_resolution_changed: false,
    resolution_fraction: 1,
    csv: { status: "off", file: "", problem: "" },
    context_start: ctx,
    context_end: ctx,
    series: {
      frame_ms: normals(1, 50, 16, 1),
      game_thread_ms: normals(2, 50, 5, 0.5),
      render_thread_ms: normals(3, 50, 6, 0.5),
      rhi_thread_ms: normals(4, 50, 3, 0.5),
      gpu_ms: normals(5, 50, 9, 0.5),
      draw_calls: Array(50).fill(1200),
      primitives: Array(50).fill(500000),
    },
    ...over,
  };
}

describe("sample results and warnings", () => {
  test("a clean sample has no warnings; each unstable condition is named", () => {
    expect(sampleWarnings(rawSample(), {})).toEqual([]);
    const cases: [Record<string, unknown>, Record<string, unknown>, RegExp][] = [
      [{ gpu_frames: 0 }, {}, /No GPU frame times/],
      [{ gpu_frames: 10 }, {}, /not drawing every frame/],
      [{}, { unattended: { throttle: { throttled: true } } }, /3 fps background/],
      [{}, { shader_jobs_remaining: 12 }, /Shader compiles were still running/],
      [{}, { pso_precache_requests: 3 }, /PSO precache/],
      [{ render_resolution_changed: true }, {}, /render resolution changed/],
      [{}, { realtime_level_viewports: 1 }, /realtime level-editor viewport/],
      [{}, { vsync: 1 }, /Frame pacing is capped/],
      [{}, { pie_window: { minimized: true } }, /PIE window was minimized/],
    ];
    for (const [over, ctx, re] of cases) {
      const w = sampleWarnings(rawSample(over, ctx), {});
      expect(w.some((x) => re.test(x))).toBe(true);
    }
    expect(sampleWarnings(rawSample(), { unavailable: "because" }).some((x) => /No GPU pass breakdown: because/.test(x))).toBe(true);
  });

  test("toStoredSample keeps the raw series, mode, resolution; passTable sorts by mean", () => {
    const s = toStoredSample(rawSample(), { Small: [1, 1, 1], Big: [5, 5, 6] }, null, new Date(0));
    expect(s.mode).toBe("pie");
    expect(s.series.gpu_ms.length).toBe(50);
    expect(s.render_resolution).toEqual({ x: 1280, y: 720 });
    expect(s.created_at).toBe("1970-01-01T00:00:00.000Z");
    const t = passTable(s.passes);
    expect(t.map((r) => r.name)).toEqual(["Big", "Small"]);
    expect(t[0]!.n).toBe(3);
  });

  test("the store keeps the last MAX_STORED_SAMPLES", () => {
    clearSampleStore();
    const base = toStoredSample(rawSample(), {}, null);
    for (let i = 0; i < MAX_STORED_SAMPLES + 5; i++) storeSample({ ...base, sample_id: `s${i}` });
    expect(getSample("s0")).toBeUndefined();
    expect(getSample(`s${MAX_STORED_SAMPLES + 4}`)).toBeDefined();
    clearSampleStore();
  });
});

function stored(id: string, gpuMu: number, seed: number, passes: Record<string, number[]> = {}, over: Partial<StoredSample> = {}): StoredSample {
  const s = toStoredSample(rawSample({ sample_id: id }), passes, null);
  s.series.gpu_ms = normals(seed, 300, gpuMu, 0.3);
  return { ...s, ...over };
}

describe("comparison", () => {
  test("GAP-130: a pass absent from SOME runs of a side is 0 ms there, not dropped from the side mean", () => {
    const a1 = stored("a1", 9, 1, { BasePass: normals(2, 300, 3, 0.2), Fog: normals(8, 300, 0.6, 0.05) });
    const a2 = stored("a2", 9, 2, { BasePass: normals(3, 300, 3, 0.2) }); // Fog never reported
    const b1 = stored("b1", 9, 4, { BasePass: normals(5, 300, 3, 0.2), Fog: normals(9, 300, 0.6, 0.05) });
    const b2 = stored("b2", 9, 5, { BasePass: normals(6, 300, 3, 0.2), Fog: normals(10, 300, 0.6, 0.05) });
    const fog = (compareSamples([a1, a2], [b1, b2]) as any).passes.find((p: any) => p.metric === "Fog");
    expect(fog.baseline_runs).toBe(2);
    expect(fog.baseline_mean).toBeCloseTo(0.3, 1); // (0.6 + 0) / 2 — before: 0.6 over one run
    expect(fog.absent_runs).toEqual({ baseline: 1, candidate: 0 });
  });

  test("GAP-130: a run WITHOUT a pass breakdown still contributes nothing (missing, not zero)", () => {
    const a = stored("a", 9, 1, {}); // no breakdown at all
    const b = stored("b", 9, 4, { BasePass: normals(5, 300, 3, 0.2) });
    const r = compareSamples([a], [b]) as any;
    const base = r.passes.find((p: any) => p.metric === "BasePass");
    expect(base.verdict).toBe("missing_in_baseline");
    expect(base.baseline_runs).toBe(0);
    expect(base.absent_runs).toBeUndefined();
  });

  test("GAP-130: a pass present in neither side's runs never appears", () => {
    const a = stored("a", 9, 1, { BasePass: normals(2, 300, 3, 0.2) });
    const b = stored("b", 9, 4, { BasePass: normals(5, 300, 3, 0.2) });
    expect((compareSamples([a], [b]) as any).passes.map((p: any) => p.metric)).toEqual(["BasePass"]);
  });

  test("gpu_ms increase found; passes sorted by |delta|; pass on one side only counts as 0 ms on the other", () => {
    const a = stored("a", 9, 1, { BasePass: normals(2, 300, 3, 0.2), Shadows: normals(3, 300, 1, 0.1) });
    const b = stored("b", 10, 4, { BasePass: normals(5, 300, 4, 0.2), Shadows: normals(6, 300, 1, 0.1), Decals: normals(7, 300, 0.2, 0.05) });
    const r = compareSamples([a], [b]) as any;
    const gpu = r.metrics.gpu_ms;
    expect(gpu.verdict).toBe("increase");
    expect(gpu.delta).toBeCloseTo(1, 0);
    expect(r.passes[0].metric).toBe("BasePass");
    // GAP-130: the baseline HAD a pass breakdown and Decals did not report in it → 0 ms there, so
    // the candidate's Decals is a measured increase, not missing data.
    const decals = r.passes.find((p: any) => p.metric === "Decals");
    expect(decals.verdict).toBe("increase");
    expect(decals.baseline_mean).toBe(0);
    expect(decals.baseline_runs).toBe(1);
    expect(decals.baseline_n).toBe(300);
    expect(decals.absent_runs).toEqual({ baseline: 1, candidate: 0 });
    expect(decals.delta).toBeCloseTo(0.2, 1);
    expect(r.passes.find((p: any) => p.metric === "BasePass").absent_runs).toBeUndefined();
    expect(r.passes.find((p: any) => p.metric === "Shadows").verdict).toBe("inconclusive");
    expect(r.warnings.some((w: string) => /One run on at least one side/.test(w))).toBe(true);
    expect(r.comparable).toBe(true);
    expect(r.does_not_prove.length).toBeGreaterThan(3);
    expect(r.noise_model).toMatch(/batch means/);
  });

  test("comparability: resolution, pose, mode, breakdown and a sample on both sides", () => {
    const a = stored("a", 9, 1);
    const b = stored("b", 9, 2, {}, {
      render_resolution: { x: 1920, y: 1080 },
      pose: { location: { x: 0, y: 0, z: 0 }, rotation: { pitch: 0, yaw: 0, roll: 0 } },
      mode: "editor",
      pass_breakdown: true,
    });
    const w = comparabilityWarnings([a], [b, a]);
    expect(w.some((x) => /resolutions differ/.test(x))).toBe(true);
    expect(w.some((x) => /same pose/.test(x))).toBe(true);
    expect(w.some((x) => /PIE and some in the editor/.test(x))).toBe(true);
    expect(w.some((x) => /pass breakdown and some did not/.test(x))).toBe(true);
    expect(w.some((x) => /same sample is on both sides/.test(x))).toBe(true);
  });
});

// ── 4. tools over a fake bridge ──────────────────────────────────────────────

const tmp = mkdtempSync(join(tmpdir(), "gpu-sample-"));
const csvPath = join(tmp, "Profile.csv");
writeFileSync(csvPath, CSV_TEXT);

type Sent = { command: string; params: Record<string, unknown> };

function fakeConn(opts: { protocol?: number; finish?: Record<string, unknown>; readsBeforeDone?: number; poseError?: boolean } = {}) {
  const sent: Sent[] = [];
  let reads = 0;
  let id = 0;
  const conn = {
    sendCommand: async (command: string, params: Record<string, unknown> = {}): Promise<Envelope> => {
      if (command === "mcp_status") return { status: "success", result: { ready: true, protocol: opts.protocol ?? PLUGIN_PROTOCOL.gpuSample } };
      sent.push({ command, params });
      if (command === "pie_capture_from_pose") {
        if (opts.poseError) return { status: "error", error: "not in PIE", error_code: "not_in_pie" };
        return { status: "success", result: { path: `C:/shots/${params.filename}`, pose_verified: true } };
      }
      if (command === "editor_gpu_sample") {
        if (params.action === "start") {
          id++;
          reads = 0;
          return { status: "success", result: { sample_id: `gpu_${id}`, state: "warming_up", finished: false } };
        }
        if (params.action === "read") {
          reads++;
          if (reads <= (opts.readsBeforeDone ?? 1)) {
            return { status: "success", result: { sample_id: params.sample_id, state: "sampling", finished: false } };
          }
          return { status: "success", result: { ...rawSample({ sample_id: params.sample_id }), ...(opts.finish ?? {}) } };
        }
        return { status: "success", result: { sample_id: params.sample_id, state: "cancelled", finished: true } };
      }
      return { status: "error", error: `unexpected ${command}` };
    },
  };
  return { conn, sent };
}

async function call(name: string, raw: Record<string, unknown>, conn: unknown): Promise<any> {
  const def = registry.get(name) as ToolDef;
  const checked = validateToolArgs(def, raw);
  if (!checked.ok) return checked.error;
  return def.handler(checked.args as never, { conn, sessionId: "S" } as unknown as ToolContext);
}

beforeEach(() => {
  __gpuTest.setPollMs(1);
});
afterAll(() => {
  __gpuTest.setPollMs(250);
  clearSampleStore();
});

describe("editor_gpu_sample (tool)", () => {
  test("below plugin protocol 10: feature_disabled, nothing sent", async () => {
    const { conn, sent } = fakeConn({ protocol: 9 });
    const env = await call("editor_gpu_sample", {}, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("feature_disabled");
    expect(sent).toEqual([]);
  });

  test("schema: ranges enforced before anything is sent; a half pose is refused", async () => {
    const { conn, sent } = fakeConn();
    expect((await call("editor_gpu_sample", { frames: 5 }, conn)).error_code).toBe("invalid_params");
    expect((await call("editor_gpu_sample", { warmup_frames: 5000 }, conn)).error_code).toBe("invalid_params");
    expect((await call("editor_gpu_sample", { bogus: 1 }, conn)).error_code).toBe("invalid_params");
    const half = await call("editor_gpu_sample", { location: { x: 0, y: 0, z: 0 } }, conn);
    expect(half.error_code).toBe("invalid_argument");
    const fovOnly = await call("editor_gpu_sample", { fov: 90 }, conn);
    expect(fovOnly.error_code).toBe("invalid_argument");
    expect(sent).toEqual([]);
  });

  test("start → read until finished → summaries; defaults forwarded; sample stored", async () => {
    clearSampleStore();
    const { conn, sent } = fakeConn({ readsBeforeDone: 2 });
    const env = await call("editor_gpu_sample", { label: "off" }, conn);
    expect(env.status).toBe("success");
    expect(sent[0]).toEqual({
      command: "editor_gpu_sample",
      params: { action: "start", frames: 120, warmup_frames: 60, pass_breakdown: true, timeout_seconds: 120, label: "off" },
    });
    expect(sent.filter((s) => s.params.action === "read").length).toBe(3);
    const r = env.result;
    expect(r.sample_id).toBe("gpu_1");
    expect(r.metrics.gpu_ms.n).toBe(50);
    expect(r.metrics.gpu_ms.mean).toBeCloseTo(9, 0);
    for (const k of ["n", "mean", "median", "p95", "min", "max", "stddev", "se", "se_method"]) {
      expect(r.metrics.frame_ms[k]).toBeDefined();
    }
    expect(r.series).toBeUndefined();
    expect(r.passes_unavailable).toMatch(/pass_breakdown was false/);
    expect(getSample("gpu_1")).toBeDefined();
  });

  test("the CSV capture becomes the pass table", async () => {
    const { conn } = fakeConn({
      finish: { pass_breakdown_requested: true, csv: { status: "written", file: csvPath, problem: "" } },
    });
    const env = await call("editor_gpu_sample", { include_frames: true }, conn);
    expect(env.status).toBe("success");
    const names = env.result.passes.map((p: any) => p.name);
    expect(names).toEqual(["BasePass", "ShadowDepths", "Unaccounted"]);
    expect(env.result.zero_passes).toEqual(["Nanite"]);
    expect(env.result.csv_rows_with_gpu).toBe(3);
    expect(env.result.series.frame_ms.length).toBe(50);
  });

  test("a capture that did not get written is reported, not fatal", async () => {
    const { conn } = fakeConn({
      finish: { pass_breakdown_requested: true, csv: { status: "busy", file: "", problem: "Another CSV profiler capture" } },
    });
    const env = await call("editor_gpu_sample", {}, conn);
    expect(env.status).toBe("success");
    expect(env.result.passes).toEqual([]);
    expect(env.result.passes_unavailable).toMatch(/ended 'busy' — Another CSV/);
    expect(env.result.warnings.some((w: string) => /No GPU pass breakdown/.test(w))).toBe(true);
  });

  test("a pose parks the view first (restore:false, render:'window') and hands it back after", async () => {
    const { conn, sent } = fakeConn();
    const pose = { location: { x: 1, y: 2, z: 3 }, rotation: { pitch: -10, yaw: 90, roll: 0 }, fov: 80 };
    const env = await call("editor_gpu_sample", pose, conn);
    expect(env.status).toBe("success");
    const cmds = sent.map((s) => s.command);
    expect(cmds[0]).toBe("pie_capture_from_pose");
    expect(cmds[cmds.length - 1]).toBe("pie_capture_from_pose");
    expect(sent[0]!.params).toMatchObject({ ...pose, restore: false, render: "window" });
    expect(sent[sent.length - 1]!.params).toMatchObject({ restore: true, render: "window" });
    expect(env.result.pose).toEqual(pose);
    expect(env.result.pose_capture.path).toMatch(/MCP_GpuSample_.*\.png$/);
    expect(env.result.pose_capture.restored).toBe(true);
    // restore_view:false leaves it parked: no second capture.
    const parked = fakeConn();
    await call("editor_gpu_sample", { ...pose, restore_view: false }, parked.conn);
    expect(parked.sent.filter((s) => s.command === "pie_capture_from_pose").length).toBe(1);
  });

  test("a pose that cannot be applied: the capture's error, nothing sampled", async () => {
    const { conn, sent } = fakeConn({ poseError: true });
    const env = await call("editor_gpu_sample", { location: { x: 0, y: 0, z: 0 }, rotation: { pitch: 0, yaw: 0, roll: 0 } }, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("not_in_pie");
    expect(env.error).toMatch(/pose could not be applied/);
    expect(sent.some((s) => s.command === "editor_gpu_sample")).toBe(false);
  });

  test("a sample the editor could not finish: timeout with the partial result, not stored", async () => {
    clearSampleStore();
    const { conn } = fakeConn({ finish: { state: "failed", failure: "only 3 of 120 frames", failure_hint: "throttle" } });
    const env = await call("editor_gpu_sample", {}, conn);
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("timeout");
    expect(env.error).toMatch(/only 3 of 120/);
    expect(env.result.metrics).toBeDefined();
    expect(getSample("gpu_1")).toBeUndefined();
  });
});

covers("editor_gpu_compare");
describe("editor_gpu_compare (tool)", () => {
  test("compares stored samples; unknown ids are named", async () => {
    clearSampleStore();
    storeSample(stored("gpu_off", 9, 1));
    storeSample(stored("gpu_on", 10, 2));
    const env = await call("editor_gpu_compare", { baseline: ["gpu_off"], candidate: ["gpu_on"] }, {});
    expect(env.status).toBe("success");
    const gpu = env.result.metrics.gpu_ms;
    expect(gpu.verdict).toBe("increase");
    expect(gpu.noise_ms).toBeGreaterThan(0);
    const bad = await call("editor_gpu_compare", { baseline: ["gpu_off"], candidate: ["nope"] }, {});
    expect(bad.status).toBe("error");
    expect(bad.error_code).toBe("invalid_argument");
    expect(bad.error).toMatch(/nope/);
    expect(bad.error_hint).toMatch(/gpu_off/);
    expect((await call("editor_gpu_compare", { baseline: [], candidate: ["gpu_on"] }, {})).error_code).toBe("invalid_params");
  });
});

// ── 5. the C++ source contract ───────────────────────────────────────────────

describe("plugin source contract (read, not compiled)", () => {
  const core = read("Private/Commands/MCPGpuProfile.cpp");
  const sampler = read("Private/Commands/MCPGpuProfile_Sampler.cpp");
  const internal = read("Private/Commands/MCPGpuProfile_Internal.h");

  test("dispatch: the bridge and the diagnostics handler route editor_gpu_sample; perf snapshot adds last_frame", () => {
    expect(code(read("Private/MCPBridge.cpp"))).toContain('CommandType == TEXT("editor_gpu_sample")');
    const diag = code(read("Private/Commands/MCPDiagnosticsCommands.cpp"));
    expect(diag).toContain('CommandType == TEXT("editor_gpu_sample")');
    expect(diag).toContain("MCPGpuProfile::HandleGpuSample(Params)");
    expect(diag).toContain('SetObjectField(TEXT("last_frame"), MCPGpuProfile::DescribeLastFrame())');
  });

  test("protocol 10 on both sides (the plugin may have moved past it)", () => {
    const level = Number(code(read("Public/MCPEditorState.h")).match(/PluginProtocol\s*=\s*(\d+);/)![1]);
    expect(level).toBeGreaterThanOrEqual(10);
    expect(PLUGIN_PROTOCOL.gpuSample).toBe(10);
  });

  test("the sampler collects the stat-unit sources and pops the GPU frame history", () => {
    const c = code(sampler);
    for (const sym of ["GGameThreadTime", "GRenderThreadTime", "GRHIThreadTime", "GNumDrawCallsRHI[0]", "GNumPrimitivesDrawnRHI[0]", "GPixelRenderCounters"]) {
      expect(c).toContain(sym);
    }
    expect(c).toContain("GpuHistory.PopFrameCycles(");
    expect(code(internal)).toContain("FRHIGPUFrameTimeHistory::FState GpuHistory;");
  });

  test("CSV capture: someone else's is left alone, the cvar is restored, the capture is ended", () => {
    const c = code(sampler);
    expect(c).toMatch(/IsCapturing\(\)\s*\|\|\s*Csv->IsEndCapturePending\(\)\s*\|\|\s*Csv->IsWritingFile\(\)/);
    expect(c).toContain('FindConsoleVariable(TEXT("r.GPUCsvStatsEnabled"))');
    expect(c).toContain("Var->Set(S.OldCsvCvarValue, ECVF_SetByCode)");
    expect(c).toContain("GpuRestoreCsvCvar(*S)");
    expect(c).toContain("Csv->EndCapture()");
    // EndCapture is only ever called on a capture this sampler started.
    expect(c).toMatch(/if \(!S\.bCsvOurs\)\s*\{\s*return true;/);
    // Cancel / timeout still settle the CSV capture (Finishing), never drop it running.
    expect(c).toMatch(/bCancelRequested\)\s*\{\s*GpuBeginFinishing/);
  });

  test("one sample at a time; the start handler refuses a second", () => {
    const c = code(core);
    expect(c).toContain("!GpuPhaseIsTerminal(Running->Phase)");
    expect(c).toContain("EMCPErrorCode::EngineBusy");
  });

  test("every new .cpp stays within the 600-line rule", () => {
    for (const f of ["MCPGpuProfile.cpp", "MCPGpuProfile_Sampler.cpp"]) {
      const lines = read("Private/Commands", f).split("\n").length;
      expect(lines).toBeLessThanOrEqual(600);
    }
  });
});
