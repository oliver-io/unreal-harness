/**
 * GAP-126 / GAP-127 — the GPU pass breakdown against RECORDED captures.
 *
 * test/fixtures/gpu/ holds six real CSV-profiler captures written by editor_gpu_sample (plugin
 * protocol 10, D3D12; 3 runs per side at one pose), reduced to FrameTime, GPU/*, RHI/DrawCalls and
 * the columns that first appeared mid-capture (renamed Late/n). recorded.json holds what the tools
 * returned for them BEFORE the fix (and the plugin's own frame_ms / gpu_ms summaries).
 *
 * The defect: the CSV profiler APPENDS a column when a series first reports mid-capture, so later
 * rows are wider than the first header; the parser aligned each row from its END against the FIRST
 * header, reading every widened row shifted (an int counter landed in GPU/SlateUI: ~2200 "ms").
 * These tests reproduce the recorded numbers with that old alignment, then pin the fixed parser
 * against an independent reference: the plugin's own frame_ms (CSV FrameTime must match it) and
 * gpu_ms (the passes must sum to just under it).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gpuPassSeries, parseCsvProfile } from "../src/gpu/csv.ts";
import { mean } from "../src/gpu/stats.ts";
import { compareSamples } from "../src/gpu/compare.ts";
import { metricSummary, toStoredSample, type StoredSample } from "../src/gpu/sample.ts";

const DIR = join(import.meta.dir, "fixtures", "gpu");
const RUNS = ["baseline_r0", "baseline_r1", "baseline_r2", "candidate_r0", "candidate_r1", "candidate_r2"] as const;
const recorded = JSON.parse(readFileSync(join(DIR, "recorded.json"), "utf8"));
const text = (name: string) => readFileSync(join(DIR, `${name}.csv`), "utf8");

/** The pre-GAP-126 alignment: first header, values taken from the END of each row. */
function legacyPasses(csv: string): Record<string, number[]> {
  const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== "");
  const columns = lines[0]!.split(",").slice(1);
  const rows: number[][] = [];
  for (const line of lines.slice(1)) {
    const f = line.split(",");
    if (f[0] === "EVENTS" || f[0]!.startsWith("[") || f.length < columns.length + 1) continue;
    rows.push(f.slice(f.length - columns.length).map((v) => (Number.isFinite(Number(v)) ? Number(v) : 0)));
  }
  return gpuPassSeries({ columns, rows, metadata: {} }).passes;
}

describe("recorded captures: the column-growth trigger is present", () => {
  test("rows grow past the first header; the trailing header extends it", () => {
    for (const run of RUNS) {
      const lines = text(run).split(/\r?\n/).filter((l) => l.trim() !== "");
      const first = lines[0]!.split(",");
      const trailing = lines.filter((l) => l.startsWith("EVENTS,")).at(-1)!.split(",");
      expect(trailing.length).toBeGreaterThan(first.length);
      expect(trailing.slice(0, first.length)).toEqual(first);
      const widths = new Set(lines.filter((l) => !l.startsWith("EVENTS") && !l.startsWith("[")).map((l) => l.split(",").length));
      expect(widths.size).toBeGreaterThan(1);
    }
  });

  test("the old alignment reproduces the recorded impossible SlateUI mean (331.817 ms)", () => {
    const old = legacyPasses(text("baseline_r0"));
    expect(Math.round(mean(old.SlateUI!) * 1000) / 1000).toBeCloseTo(recorded.baseline_r0.recorded_slateui.mean, 2);
    expect(recorded.recorded_compare.SlateUI.baseline_mean).toBeGreaterThan(100); // what the A/B reported
  });
});

describe("fixed parser vs the plugin's own numbers", () => {
  for (const run of RUNS) {
    test(`${run}: CSV FrameTime matches frame_ms; passes plausible and sum to just under gpu_ms`, () => {
      const cap = parseCsvProfile(text(run));
      const frameCol = cap.columns.indexOf("FrameTime");
      const csvFrame = mean(cap.rows.map((r) => r[frameCol]!));
      const rec = recorded[run].recorded_metrics;
      // Same frames, two sources (CSV FrameTime vs the sampler's frame_ms): within 0.1 ms.
      expect(Math.abs(csvFrame - rec.frame_ms.mean)).toBeLessThan(0.1);
      const passes = gpuPassSeries(cap).passes;
      const means = Object.values(passes).map((v) => mean(v));
      for (const m of means) expect(m).toBeLessThan(rec.gpu_ms.mean);
      const sum = means.reduce((a, b) => a + b, 0);
      // Exclusive pass times + Unaccounted cover the graphics queue: just under the whole-frame GPU time.
      expect(sum).toBeLessThanOrEqual(rec.gpu_ms.mean + 0.5);
      expect(sum).toBeGreaterThan(rec.gpu_ms.mean - 1.0);
      expect(mean(passes.SlateUI!)).toBeLessThan(5);
    });
  }
});

/** A stored sample built from a fixture: passes from the CSV, frame series flat at the recorded means. */
function storedFrom(run: string, csvPasses: Record<string, number[]>): StoredSample {
  const rec = recorded[run].recorded_metrics;
  const n = rec.gpu_ms.n as number;
  // A deterministic series with the recorded mean / spread (alternating ±stddev).
  const series = (mu: number, sd: number) => Array.from({ length: n }, (_, i) => mu + (i % 2 ? sd : -sd));
  const raw = {
    sample_id: run,
    context_start: { pie_active: true, rhi_name: "D3D12" },
    render_resolution: { x: 1280, y: 720 },
    series: {
      frame_ms: series(rec.frame_ms.mean, rec.frame_ms.stddev),
      game_thread_ms: [],
      render_thread_ms: [],
      rhi_thread_ms: [],
      gpu_ms: series(rec.gpu_ms.mean, rec.gpu_ms.stddev),
      draw_calls: [],
      primitives: [],
    },
  };
  return toStoredSample(raw, csvPasses, null);
}

describe("the A/B over the recorded runs", () => {
  const fixed = Object.fromEntries(RUNS.map((r) => [r, gpuPassSeries(parseCsvProfile(text(r))).passes]));
  const legacy = Object.fromEntries(RUNS.map((r) => [r, legacyPasses(text(r))]));
  const side = (prefix: string, passes: Record<string, Record<string, number[]>>) =>
    RUNS.filter((r) => r.startsWith(prefix)).map((r) => storedFrom(r, passes[r]!));

  test("no pass mean exceeds a frame; the previously absurd passes are sub-frame", () => {
    const r = compareSamples(side("baseline", fixed), side("candidate", fixed)) as any;
    for (const p of r.passes) {
      expect(p.baseline_mean ?? 0).toBeLessThan(20);
      expect(p.candidate_mean ?? 0).toBeLessThan(20);
    }
    for (const name of ["SlateUI", "Unaccounted", "VirtualTextureUpdate", "MotionBlur"]) {
      const row = r.passes.find((p: any) => p.metric === name);
      if (!row) continue;
      expect(Math.abs(row.delta)).toBeLessThan(1);
    }
  });

  test("whole-frame gpu_ms is untouched by the fix (it never comes from the CSV)", () => {
    const withFixed = compareSamples(side("baseline", fixed), side("candidate", fixed)) as any;
    const withLegacy = compareSamples(side("baseline", legacy), side("candidate", legacy)) as any;
    expect(withFixed.metrics.gpu_ms).toEqual(withLegacy.metrics.gpu_ms);
    expect(withFixed.metrics.frame_ms).toEqual(withLegacy.metrics.frame_ms);
    // And per sample: the gpu_ms summary depends only on the plugin's series.
    for (const run of RUNS) {
      expect(metricSummary(storedFrom(run, fixed[run]!).series.gpu_ms)).toEqual(
        metricSummary(storedFrom(run, legacy[run]!).series.gpu_ms),
      );
    }
    // The candidate−baseline gpu_ms delta equals the recorded per-run means' difference.
    const b = RUNS.filter((r) => r.startsWith("baseline")).map((r) => recorded[r].recorded_metrics.gpu_ms.mean);
    const c = RUNS.filter((r) => r.startsWith("candidate")).map((r) => recorded[r].recorded_metrics.gpu_ms.mean);
    expect(withFixed.metrics.gpu_ms.delta).toBeCloseTo(mean(c) - mean(b), 2);
  });

  test("GAP-130: VirtualTexture never reported in candidate_r1 — counted as 0 ms there, all 3 runs used", () => {
    expect(fixed.candidate_r1!.VirtualTexture).toBeUndefined();
    const r = compareSamples(side("baseline", fixed), side("candidate", fixed)) as any;
    const vt = r.passes.find((p: any) => p.metric === "VirtualTexture");
    expect(vt.candidate_runs).toBe(3);
    expect(vt.absent_runs).toEqual({ baseline: 0, candidate: 1 });
    const runMeans = ["candidate_r0", "candidate_r2"].map((k) => mean(fixed[k]!.VirtualTexture!));
    expect(vt.candidate_mean).toBeCloseTo((runMeans[0]! + 0 + runMeans[1]!) / 3, 3);
    // every other pass row is reported by every run of the recorded set
    for (const p of r.passes) if (p.metric !== "VirtualTexture") expect(p.absent_runs).toBeUndefined();
    for (const p of r.passes) expect([p.baseline_runs, p.candidate_runs]).toEqual([3, 3]);
  });

  test("metrics is an object keyed by name in compare, as in a sample", () => {
    const r = compareSamples(side("baseline", fixed), side("candidate", fixed)) as any;
    expect(Array.isArray(r.metrics)).toBe(false);
    expect(Object.keys(r.metrics)).toEqual([
      "frame_ms",
      "game_thread_ms",
      "render_thread_ms",
      "rhi_thread_ms",
      "gpu_ms",
      "draw_calls",
      "primitives",
    ]);
    expect(r.metrics.gpu_ms.metric).toBe("gpu_ms");
    expect(Array.isArray(r.passes)).toBe(true);
  });
});
