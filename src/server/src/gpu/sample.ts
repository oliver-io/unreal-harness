/**
 * editor_gpu_sample result building and the in-memory sample store — pure, no editor.
 *
 * The plugin (MCPGpuProfile.cpp) only collects: per-frame series and the conditions at the
 * start and end of the window. Everything a caller reads — summaries, the pass table, the
 * warnings about conditions that make numbers unstable — is computed here, and the sample is
 * kept by id so editor_gpu_compare can work from the raw frames, not from rounded summaries.
 */

import { isRecord } from "../bridge/envelope.ts";
import { round3, standardErrorOfMean, summarize } from "./stats.ts";

/** The per-frame series the plugin returns (`series` of a finished editor_gpu_sample read). */
export const SERIES_METRICS = [
  "frame_ms",
  "game_thread_ms",
  "render_thread_ms",
  "rhi_thread_ms",
  "gpu_ms",
  "draw_calls",
  "primitives",
] as const;
export type SeriesMetric = (typeof SERIES_METRICS)[number];

export interface SamplePose {
  location: { x: number; y: number; z: number };
  rotation: { pitch: number; yaw: number; roll: number };
  fov?: number;
}

export interface StoredSample {
  sample_id: string;
  label: string;
  created_at: string;
  mode: "pie" | "editor";
  pose: SamplePose | null;
  series: Record<SeriesMetric, number[]>;
  /** GPU pass name → per-frame exclusive ms (empty when there is no pass breakdown). */
  passes: Record<string, number[]>;
  pass_breakdown: boolean;
  render_resolution: { x: number; y: number } | null;
  rhi_name: string;
}

function numArray(v: unknown): number[] {
  return Array.isArray(v) ? v.filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : [];
}

function sizeOf(v: unknown): { x: number; y: number } | null {
  return isRecord(v) && typeof v.x === "number" && typeof v.y === "number" ? { x: v.x, y: v.y } : null;
}

/** A metric's summary for the caller: n, mean, median, p95, min, max, stddev, se (+ how). */
export function metricSummary(values: readonly number[]): Record<string, unknown> | null {
  const s = summarize(values);
  if (!s) return null;
  const e = standardErrorOfMean(values);
  return {
    n: s.n,
    mean: round3(s.mean),
    median: round3(s.median),
    p95: round3(s.p95),
    min: round3(s.min),
    max: round3(s.max),
    stddev: round3(s.stddev),
    se: round3(e.se),
    se_method: e.method,
  };
}

/** The pass table, largest mean first. */
export function passTable(passes: Record<string, number[]>): Record<string, unknown>[] {
  const rows: { name: string; mean: number; summary: Record<string, unknown> }[] = [];
  for (const [name, values] of Object.entries(passes)) {
    const summary = metricSummary(values);
    if (summary) rows.push({ name, mean: Number(summary.mean), summary });
  }
  rows.sort((a, b) => b.mean - a.mean);
  return rows.map((r) => ({ name: r.name, ...r.summary }));
}

const get = (o: unknown, ...path: string[]): unknown => {
  let cur: unknown = o;
  for (const k of path) {
    if (!isRecord(cur)) return undefined;
    cur = cur[k];
  }
  return cur;
};

/**
 * Conditions that make the numbers unstable or not what the caller probably meant. Each one
 * is a sentence an agent can act on. `raw` is the plugin's finished read.
 */
export function sampleWarnings(
  raw: Record<string, unknown>,
  passInfo: { unavailable?: string; video_memory?: { frames: number; over_budget_frames: number; over_budget_mb: { median: number; max: number } } },
): string[] {
  const w: string[] = [];
  const vm = passInfo.video_memory;
  if (vm && vm.over_budget_frames > 0) {
    w.push(
      `Video memory was over the OS budget in ${vm.over_budget_frames} of ${vm.frames} frames (median ${vm.over_budget_mb.median} MB, max ${vm.over_budget_mb.max} MB over): ` +
        "the OS demotes video memory to system memory there, so these timings are not comparable with a sample taken within budget (video_memory{} has the numbers).",
    );
  }
  const start = raw.context_start;
  const end = raw.context_end;
  const frames = numArray(get(raw, "series", "frame_ms")).length;
  const gpuFrames = typeof raw.gpu_frames === "number" ? raw.gpu_frames : 0;
  const rhi = String(get(start, "rhi_name") ?? "");

  if (gpuFrames === 0) {
    w.push(
      `No GPU frame times arrived (RHI '${rhi || "unknown"}'): a -nullrhi / headless editor has no GPU, and an RHI without ` +
        "timestamp queries reports none. gpu_ms and the pass breakdown are unavailable; frame and thread times are still valid.",
    );
  } else if (frames > 0 && gpuFrames < frames * 0.5) {
    w.push(
      `Only ${gpuFrames} GPU frames for ${frames} engine frames: the viewport is not drawing every frame (a non-realtime ` +
        "editor viewport only redraws when something changes). Sample in PIE, or switch the level viewport to realtime.",
    );
  }
  if (get(start, "unattended", "throttle", "throttled") === true || get(end, "unattended", "throttle", "throttled") === true) {
    w.push(
      "The editor was at its 3 fps background CPU throttle during the window: frame and thread times are distorted. " +
        "Run with unattended mode on (editor_set_unattended {enabled:true}) or a harness-started PIE session.",
    );
  }
  const shaderStart = Number(get(start, "shader_jobs_remaining") ?? 0);
  const shaderEnd = Number(get(end, "shader_jobs_remaining") ?? 0);
  if (shaderStart > 0 || shaderEnd > 0) {
    w.push(
      `Shader compiles were still running (${shaderStart} jobs at the start, ${shaderEnd} at the end): compile work and ` +
        "placeholder materials skew both CPU and GPU numbers. Wait until shader_jobs_remaining is 0 (editor_perf_snapshot last_frame), then re-sample.",
    );
  }
  const psoStart = Number(get(start, "pso_precache_requests") ?? 0);
  const psoEnd = Number(get(end, "pso_precache_requests") ?? 0);
  if (psoStart > 0 || psoEnd > 0) {
    w.push(
      `PSO precache requests were outstanding (${psoStart} at the start, ${psoEnd} at the end): pipeline compiles cause ` +
        "hitches. Raise warmup_frames or re-sample once they settle.",
    );
  }
  if (raw.render_resolution_changed === true) {
    w.push(
      "The render resolution changed during the window (dynamic resolution, or the window was resized): GPU time scales " +
        "with pixels, so the sample mixes resolutions. Disable dynamic resolution / keep the window size fixed.",
    );
  }
  const pieActive = get(start, "pie_active") === true;
  const realtimeLevel = Number(get(start, "realtime_level_viewports") ?? 0);
  if (pieActive && realtimeLevel > 0) {
    w.push(
      `${realtimeLevel} realtime level-editor viewport(s) were visible during PIE: each draws its own scene every frame, ` +
        "and gpu_ms is the GPU's whole frame — their cost is included. Keep the same viewport layout across an A/B, or turn realtime off.",
    );
  }
  if (get(start, "pie_active") !== get(end, "pie_active")) {
    w.push("PIE started or stopped during the window: the sample mixes the editor world and the game.");
  }
  const vsync = Number(get(start, "vsync") ?? 0);
  const maxFps = Number(get(start, "max_fps") ?? 0);
  if (vsync > 0 || maxFps > 0) {
    w.push(
      `Frame pacing is capped (r.VSync ${vsync}, t.MaxFPS ${maxFps}): frame_ms and game_thread_ms include the wait for ` +
        "the cap. gpu_ms and the pass timings are GPU work and stay comparable; for CPU-side comparisons set r.VSync 0 and t.MaxFPS 0.",
    );
  }
  if (pieActive && get(start, "pie_window", "minimized") === true) {
    w.push(
      "The PIE window was minimized: the game viewport draws into ~1 pixel, so the GPU numbers do not describe the real view. " +
        "Restore the window (or pass a pose, which needs it visible).",
    );
  }
  if (passInfo.unavailable) w.push(`No GPU pass breakdown: ${passInfo.unavailable}`);
  return w;
}

/** The StoredSample for a finished plugin read plus the parsed passes. */
export function toStoredSample(
  raw: Record<string, unknown>,
  passes: Record<string, number[]>,
  pose: SamplePose | null,
  now: Date = new Date(),
): StoredSample {
  const series = {} as Record<SeriesMetric, number[]>;
  for (const m of SERIES_METRICS) series[m] = numArray(get(raw, "series", m));
  return {
    sample_id: String(raw.sample_id ?? ""),
    label: String(raw.label ?? ""),
    created_at: now.toISOString(),
    mode: get(raw, "context_start", "pie_active") === true ? "pie" : "editor",
    pose,
    series,
    passes,
    pass_breakdown: raw.pass_breakdown_requested === true,
    render_resolution: sizeOf(raw.render_resolution),
    rhi_name: String(get(raw, "context_start", "rhi_name") ?? ""),
  };
}

/** The caller-facing result of editor_gpu_sample. */
export function sampleResult(
  raw: Record<string, unknown>,
  stored: StoredSample,
  extra: {
    warnings: string[];
    passes_unavailable?: string;
    zero_passes?: string[];
    csv_rows?: number;
    csv_rows_with_gpu?: number;
    video_memory?: unknown;
    pose_capture?: Record<string, unknown>;
    include_frames?: boolean;
  },
): Record<string, unknown> {
  const metrics: Record<string, unknown> = {};
  for (const m of SERIES_METRICS) metrics[m] = metricSummary(stored.series[m]);
  const start = raw.context_start;
  const end = raw.context_end;
  const out: Record<string, unknown> = {
    sample_id: stored.sample_id,
    label: stored.label,
    state: raw.state,
    mode: stored.mode,
    frames: stored.series.frame_ms.length,
    warmup_frames: raw.warmup_frames,
    sampling_wall_ms: raw.sampling_wall_ms,
    gpu_frames: raw.gpu_frames,
    gpu_disjoint: raw.gpu_disjoint,
    resolution: {
      render: stored.render_resolution,
      render_first: sizeOf(raw.render_resolution_first),
      changed: raw.render_resolution_changed === true,
      fraction: raw.resolution_fraction,
      game_viewport: sizeOf(get(start, "game_viewport_size")),
    },
    metrics,
    passes: passTable(stored.passes),
    passes_source: "csv_profiler: per-frame EXCLUSIVE ms of each GPU stat on graphics queue 0; 'Unaccounted' = queue time no stat covered",
    pose: stored.pose,
    context: {
      pie_active: get(start, "pie_active"),
      rhi_name: get(start, "rhi_name"),
      adapter_name: get(start, "adapter_name"),
      gpu_timestamps_supported: get(start, "gpu_timestamps_supported"),
      vsync: get(start, "vsync"),
      max_fps: get(start, "max_fps"),
      fixed_time_step: get(start, "fixed_time_step"),
      realtime_level_viewports: get(start, "realtime_level_viewports"),
      shader_jobs_remaining: { start: get(start, "shader_jobs_remaining"), end: get(end, "shader_jobs_remaining") },
      pso_precache_requests: { start: get(start, "pso_precache_requests"), end: get(end, "pso_precache_requests") },
      throttled: {
        start: get(start, "unattended", "throttle", "throttled") ?? null,
        end: get(end, "unattended", "throttle", "throttled") ?? null,
      },
      pie_window: get(start, "pie_window") ?? null,
    },
    csv: raw.csv,
    warnings: extra.warnings,
  };
  if (extra.passes_unavailable) out.passes_unavailable = extra.passes_unavailable;
  if (extra.zero_passes && extra.zero_passes.length) out.zero_passes = extra.zero_passes;
  if (extra.csv_rows !== undefined) out.csv_rows = extra.csv_rows;
  if (extra.csv_rows_with_gpu !== undefined) out.csv_rows_with_gpu = extra.csv_rows_with_gpu;
  if (extra.video_memory) out.video_memory = extra.video_memory;
  if (extra.pose_capture) out.pose_capture = extra.pose_capture;
  if (extra.include_frames) out.series = stored.series;
  return out;
}

// ── The store: finished samples by id, for editor_gpu_compare ───────────────

export const MAX_STORED_SAMPLES = 64;
const store = new Map<string, StoredSample>();

export function storeSample(s: StoredSample): void {
  store.delete(s.sample_id);
  store.set(s.sample_id, s);
  while (store.size > MAX_STORED_SAMPLES) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export function getSample(id: string): StoredSample | undefined {
  return store.get(id);
}

export function storedSampleIds(): string[] {
  return [...store.keys()];
}

/** Test hook. */
export function clearSampleStore(): void {
  store.clear();
}
