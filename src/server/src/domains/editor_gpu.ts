/**
 * GPU profiling tools (domain "editor"): editor_gpu_sample and editor_gpu_compare.
 *
 * editor_gpu_sample is a composite over primitives, auditable here (ARCHITECTURE §3.1):
 *   1. optional pose → pie_capture_from_pose {restore:false, render:"window"} parks the PIE view
 *      at the pose (the sanctioned capture rig; its image is the record of what was measured);
 *   2. editor_gpu_sample {action:"start"} on the plugin starts the per-frame sampler, then
 *      {action:"read"} is polled until it finishes (MCPGpuProfile.cpp — it only collects);
 *   3. the CSV capture the plugin wrote (when pass_breakdown) is parsed here (gpu/csv.ts);
 *   4. statistics and warnings are computed here (gpu/stats.ts, gpu/sample.ts), the raw sample
 *      is stored by id for editor_gpu_compare;
 *   5. with a pose and restore_view (default), pie_capture_from_pose {restore:true} hands the
 *      view back.
 * editor_gpu_compare is server-local: it reads stored samples only (gpu/compare.ts).
 */

import { readFileSync } from "node:fs";
import { z } from "zod";
import type { ToolContext, ToolDef } from "../registry/types.ts";
import { defineTool, pluginTooOld, PLUGIN_PROTOCOL } from "./_shared.ts";
import { envelopeError, isRecord, type Envelope } from "../bridge/envelope.ts";
import { ErrorCode } from "../bridge/errors.ts";
import { decodeCsvBytes, gpuPassSeries, parseCsvProfile, videoMemory, type VideoMemory } from "../gpu/csv.ts";
import {
  getSample,
  sampleResult,
  sampleWarnings,
  storedSampleIds,
  storeSample,
  toStoredSample,
  type SamplePose,
  type StoredSample,
} from "../gpu/sample.ts";
import { compareSamples } from "../gpu/compare.ts";

/** How often the finished-yet? read is sent. Test hook below. */
let pollMs = 250;
/** Beyond the sampler's own timeout: the CSV settle budget (20 s in the plugin) plus margin. */
const EXTRA_WAIT_MS = 30_000;

export const __gpuTest = {
  setPollMs(ms: number): void {
    pollMs = ms;
  },
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const PoseVec3 = z.object({ x: z.number(), y: z.number(), z: z.number() });
const PoseRotator = z.object({ pitch: z.number(), yaw: z.number(), roll: z.number() });

function withResult(env: Envelope, result: unknown): Envelope {
  return { ...env, result };
}

/** Parse the plugin's CSV capture into per-pass series; an `unavailable` reason otherwise. */
export function loadPasses(raw: Record<string, unknown>): {
  passes: Record<string, number[]>;
  unavailable?: string;
  zero_passes?: string[];
  rows?: number;
  rows_with_gpu?: number;
  video_memory?: VideoMemory;
} {
  if (raw.pass_breakdown_requested !== true) return { passes: {}, unavailable: "pass_breakdown was false." };
  const csv = isRecord(raw.csv) ? raw.csv : {};
  const status = String(csv.status ?? "off");
  const problem = String(csv.problem ?? "");
  if (status !== "written") {
    return { passes: {}, unavailable: `the CSV capture ended '${status}'${problem ? ` — ${problem}` : ""}.` };
  }
  const file = String(csv.file ?? "");
  let text: string;
  try {
    text = decodeCsvBytes(readFileSync(file));
  } catch (e) {
    return { passes: {}, unavailable: `the CSV file could not be read (${file}): ${(e as Error).message}` };
  }
  try {
    const capture = parseCsvProfile(text);
    const series = gpuPassSeries(capture);
    const video_memory = videoMemory(capture) ?? undefined;
    if (series.gpu_columns === 0) {
      return {
        video_memory,
        passes: {},
        unavailable:
          "the CSV capture has no GPU/* columns — the GPU stats never reached the CSV profiler (no timestamp queries on this RHI, " +
          `-nullrhi, or r.GPUCsvStatsEnabled could not be switched on${problem ? `: ${problem}` : ""}).`,
        rows: series.rows,
        rows_with_gpu: 0,
      };
    }
    return {
      video_memory,
      passes: series.passes,
      zero_passes: series.zero_passes,
      rows: series.rows,
      rows_with_gpu: series.rows_with_gpu,
      ...(series.rows_with_gpu === 0 ? { unavailable: "the CSV capture's GPU columns were all 0 for every frame." } : {}),
    };
  } catch (e) {
    return { passes: {}, unavailable: `the CSV file could not be parsed (${file}): ${(e as Error).message}` };
  }
}

const editorGpuSample = defineTool({
  name: "editor_gpu_sample",
  domain: "editor",
  command: "editor_gpu_sample",
  description:
    "Measure rendering cost over N frames and return distributions, not a snapshot: frame_ms, game / render / RHI " +
    "thread ms, gpu_ms (the GPU's busy time per GPU frame), draw_calls and primitives — each with n, mean, median, " +
    "p95, min, max, stddev and se (standard error of the mean) — plus a GPU PASS BREAKDOWN (passes[]: BasePass, " +
    "ShadowDepths, Translucency, PostProcessing, Lights, … — per-frame exclusive ms of each engine GPU stat, " +
    "'Unaccounted' = queue time no stat covered) from a CSV-profiler capture of the same window, video_memory{} " +
    "(D3D: the OS budget for local video memory, the memory in use, and MB over budget per frame — the number of the " +
    "engine's on-screen 'Video memory has been exhausted (N MB over budget)' line, which is never logged), the render " +
    "resolution, and warnings[] for every condition that makes numbers unstable (background CPU throttle, shader / " +
    "PSO compiles still running, dynamic resolution, realtime editor viewports drawing alongside PIE, a minimized PIE " +
    "window, vsync / frame cap, no GPU timings on this RHI). Works in PIE or on the editor viewport (a non-realtime " +
    "level viewport does not draw every frame — warned). warmup_frames (default 60) are skipped first. FIXED POSE " +
    "(PIE only): pass location + rotation (+ fov) — the view is parked there through pie_capture_from_pose " +
    "(restore:false, render:'window'; its image path is returned as pose_capture.path, the record of what was " +
    "measured) and handed back afterwards (restore_view, default true). The sample is stored by sample_id for " +
    "editor_gpu_compare (the A/B helper). STABLE NUMBERS: same pose, fixed window size, r.VSync 0 and t.MaxFPS 0 " +
    "(or a fixed cap for both runs), unattended mode or a harness-started PIE session (no 3 fps throttle), shader " +
    "compiles settled (editor_perf_snapshot last_frame.shader_jobs_remaining 0), enough warm-up. The call waits for " +
    "the sample (frames at the editor's frame rate + up to 20 s to write the CSV). One sample at a time. Needs plugin " +
    "protocol 10. Errors: feature_disabled (older plugin), engine_busy (another sample running), timeout (the editor " +
    "did not tick the frames in timeout_seconds — the partial result is attached), not_in_pie / engine_busy from " +
    "the pose capture.",
  input: z.object({
    frames: z
      .number()
      .int()
      .min(10)
      .max(2000)
      .optional()
      .default(120)
      .describe("Engine frames to record after the warm-up (10-2000, default 120). More frames = smaller noise."),
    warmup_frames: z
      .number()
      .int()
      .min(0)
      .max(1000)
      .optional()
      .default(60)
      .describe("Frames skipped before recording (0-1000, default 60): lets the view, streaming and temporal effects settle."),
    pass_breakdown: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Capture the per-pass GPU timings with the engine CSV profiler (default true; turns r.GPUCsvStatsEnabled on for the " +
          "window and restores it). The capture adds a little CPU overhead — keep it the same for both sides of an A/B. " +
          "Skipped (with a reason) if another CSV capture is running.",
      ),
    label: z.string().max(128).optional().describe("Free text kept with the sample, e.g. 'cobble_uneven_on'."),
    location: PoseVec3.optional().describe("PIE camera pose location {x,y,z} (with rotation). Omit to measure the current view."),
    rotation: PoseRotator.optional().describe("PIE camera pose rotation {pitch,yaw,roll} (with location)."),
    fov: z.number().gt(0).lt(180).optional().describe("Horizontal fov for the pose (degrees). Omit for the camera default."),
    restore_view: z
      .boolean()
      .optional()
      .default(true)
      .describe("With a pose: hand the view back to the game afterwards (default true). false keeps it parked (e.g. for the next A/B run)."),
    timeout_seconds: z
      .number()
      .min(5)
      .max(600)
      .optional()
      .default(120)
      .describe("Give up when warm-up + frames have not run in this many seconds (5-600, default 120)."),
    include_frames: z
      .boolean()
      .optional()
      .default(false)
      .describe("Also return the raw per-frame series (large). The stored sample always keeps them for editor_gpu_compare."),
  }),
  annotations: { readOnlyHint: true },
  handler: async (a, ctx: ToolContext) => {
    if ((a.location === undefined) !== (a.rotation === undefined)) {
      return envelopeError("editor_gpu_sample: location and rotation go together (a pose needs both)", {
        code: ErrorCode.INVALID_ARGUMENT,
        hint: "Pass both location and rotation (e.g. from editor_viewport_get_camera), or neither. Nothing was sent to the editor.",
      });
    }
    if (a.fov !== undefined && a.location === undefined) {
      return envelopeError("editor_gpu_sample: fov is part of a pose; pass location and rotation with it", {
        code: ErrorCode.INVALID_ARGUMENT,
        hint: "Nothing was sent to the editor.",
      });
    }
    const tooOld = await pluginTooOld(ctx.conn, PLUGIN_PROTOCOL.gpuSample, "editor_gpu_sample");
    if (tooOld) return tooOld;

    // 1. Park the view at the pose (PIE only).
    let pose: SamplePose | null = null;
    let poseCapture: Record<string, unknown> | undefined;
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
    const captureBase = `MCP_GpuSample_${stamp}_${Math.floor(Math.random() * 1e6)}`;
    const captureParams = (restore: boolean, suffix: string): Record<string, unknown> => {
      const p: Record<string, unknown> = {
        location: a.location,
        rotation: a.rotation,
        restore,
        render: "window",
        filename: `${captureBase}${suffix}.png`,
      };
      if (a.fov !== undefined) p.fov = a.fov;
      return p;
    };
    if (a.location && a.rotation) {
      pose = { location: a.location, rotation: a.rotation, ...(a.fov !== undefined ? { fov: a.fov } : {}) };
      const parked = await ctx.conn.sendCommand("pie_capture_from_pose", captureParams(false, ""));
      if (parked.status !== "success") {
        return {
          ...parked,
          error:
            `editor_gpu_sample: the pose could not be applied, nothing was sampled — ${parked.error ?? "pie_capture_from_pose failed"}`,
        };
      }
      const r = isRecord(parked.result) ? parked.result : {};
      poseCapture = { path: r.path ?? r.file_path, pose_verified: r.pose_verified, rendered_pose: r.rendered_pose };
    }
    const handBack = async (): Promise<void> => {
      if (!pose || !a.restore_view || !poseCapture) return;
      const back = await ctx.conn.sendCommand("pie_capture_from_pose", captureParams(true, "_after"));
      const r = isRecord(back.result) ? back.result : {};
      poseCapture.restored = back.status === "success";
      poseCapture.after_path = back.status === "success" ? (r.path ?? r.file_path) : null;
      if (back.status !== "success") poseCapture.restore_error = back.error;
    };

    // 2. Start the sampler.
    const started = await ctx.conn.sendCommand("editor_gpu_sample", {
      action: "start",
      frames: a.frames,
      warmup_frames: a.warmup_frames,
      pass_breakdown: a.pass_breakdown,
      timeout_seconds: a.timeout_seconds,
      label: a.label ?? "",
    });
    if (started.status !== "success") {
      await handBack();
      return started;
    }
    const id = String((isRecord(started.result) ? started.result : {}).sample_id ?? "");

    // 3. Wait for it.
    const deadline = Date.now() + a.timeout_seconds * 1000 + EXTRA_WAIT_MS;
    let raw: Record<string, unknown> = isRecord(started.result) ? started.result : {};
    while (raw.finished !== true) {
      if (ctx.signal?.aborted) {
        await ctx.conn.sendCommand("editor_gpu_sample", { action: "cancel", sample_id: id });
        await handBack();
        return envelopeError("editor_gpu_sample: the call was cancelled; the sample was stopped.", {
          code: ErrorCode.INTERNAL,
        });
      }
      if (Date.now() > deadline) {
        await ctx.conn.sendCommand("editor_gpu_sample", { action: "cancel", sample_id: id });
        await handBack();
        return withResult(
          envelopeError(`editor_gpu_sample: sample ${id} did not finish within ${a.timeout_seconds + EXTRA_WAIT_MS / 1000} s; it was cancelled.`, {
            code: ErrorCode.TIMEOUT,
            hint: "The editor stopped ticking (a modal dialog, a blocked game thread) or the CSV file never finished writing. Check mcp_status, then retry.",
          }),
          raw,
        );
      }
      await sleep(pollMs);
      const read = await ctx.conn.sendCommand(
        "editor_gpu_sample",
        { action: "read", sample_id: id },
        { idempotent: true },
      );
      if (read.status !== "success") {
        // engine_busy / a transient drop: keep waiting until the deadline.
        if (read.error_code === ErrorCode.INVALID_ARGUMENT) {
          await handBack();
          return read;
        }
        continue;
      }
      raw = isRecord(read.result) ? read.result : {};
    }
    await handBack();

    // 4. Passes, statistics, warnings, store.
    const passInfo = loadPasses(raw);
    const stored: StoredSample = toStoredSample(raw, passInfo.passes, pose);
    const warnings = sampleWarnings(raw, { unavailable: passInfo.unavailable, video_memory: passInfo.video_memory });
    if (poseCapture && poseCapture.restored === false) {
      warnings.push(`The view could not be handed back after the sample: ${String(poseCapture.restore_error ?? "")}`);
    }
    const result = sampleResult(raw, stored, {
      warnings,
      passes_unavailable: passInfo.unavailable,
      zero_passes: passInfo.zero_passes,
      csv_rows: passInfo.rows,
      csv_rows_with_gpu: passInfo.rows_with_gpu,
      video_memory: passInfo.video_memory,
      pose_capture: poseCapture,
      include_frames: a.include_frames,
    });
    if (raw.state === "failed") {
      return withResult(
        envelopeError(String(raw.failure ?? "editor_gpu_sample: the sample failed"), {
          code: ErrorCode.TIMEOUT,
          hint: String(raw.failure_hint ?? ""),
        }),
        result,
      );
    }
    if (raw.state === "done" && stored.series.frame_ms.length > 0) storeSample(stored);
    return { status: "success", result };
  },
});

const editorGpuCompare = defineTool({
  name: "editor_gpu_compare",
  domain: "editor",
  description:
    "A/B two sets of editor_gpu_sample runs (by sample_id) and say whether each difference is REAL or within " +
    "noise. metrics is an OBJECT keyed by metric name (frame_ms, game_thread_ms, render_thread_ms, rhi_thread_ms, " +
    "gpu_ms, draw_calls, primitives — the same shape as editor_gpu_sample's metrics); passes is a LIST of every GPU " +
    "pass on either side. Each row: baseline_mean, candidate_mean, delta (candidate − baseline), delta_pct, median_delta, " +
    "ci95, noise_ms (the 95% half-width — the smallest difference this data can tell from zero), noise_method, " +
    "verdict ('increase' | 'decrease' only when ci95 excludes 0, else 'inconclusive'; 'missing_in_baseline' / " +
    "'missing_in_candidate' when that side has no pass breakdown at all). A pass that did not report in a run that " +
    "HAS a breakdown ran 0 ms there and is counted as 0 (absent_runs {baseline, candidate} says how many) — so a pass " +
    "that appears or disappears in the candidate is a measured increase / decrease. Passes are sorted by |delta|. Noise: per run, batch means " +
    "over 10 contiguous batches (absorbs frame-to-frame correlation) or s/sqrt(n), whichever is larger; with 2+ runs " +
    "per side the spread of the run means (run-to-run drift) is used when larger — so INTERLEAVE runs (A, B, A, B) " +
    "and pass every run's id. Also returns comparable + warnings[] (different resolution / pose / PIE-vs-editor / RHI " +
    "/ pass_breakdown, a single run per side) and does_not_prove[]. Server-only: reads samples kept by this server " +
    "process (the last 64; lost on a server restart). Read-only.",
  input: z.object({
    baseline: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .describe("sample_ids of the baseline runs (e.g. the material switched OFF), one or more."),
    candidate: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .describe("sample_ids of the candidate runs (e.g. the material switched ON), one or more."),
  }),
  annotations: { readOnlyHint: true, idempotentHint: true },
  handler: async (a) => {
    const missing = [...a.baseline, ...a.candidate].filter((id) => !getSample(id));
    if (missing.length) {
      const known = storedSampleIds();
      return envelopeError(`editor_gpu_compare: unknown sample_id(s): ${[...new Set(missing)].join(", ")}`, {
        code: ErrorCode.INVALID_ARGUMENT,
        hint:
          `Samples are kept in this MCP server process only (the last 64, lost on restart); a failed sample is not kept. ` +
          `Known ids: ${known.length ? known.slice(-20).join(", ") : "(none)"}. Re-run editor_gpu_sample.`,
      });
    }
    const baseline = a.baseline.map((id) => getSample(id)!);
    const candidate = a.candidate.map((id) => getSample(id)!);
    return { status: "success", result: compareSamples(baseline, candidate) };
  },
});

export const editorGpuTools: ToolDef[] = [editorGpuSample, editorGpuCompare];
