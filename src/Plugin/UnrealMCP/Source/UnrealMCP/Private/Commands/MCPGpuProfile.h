#pragma once

// editor_gpu_sample (plugin protocol 10) — a per-frame GPU / thread timing sampler run from the
// core ticker — and the last-frame counters editor_perf_snapshot reports. The design notes and
// the engine facts (UE 5.7 file:line) are at the top of MCPGpuProfile.cpp. Statistics (mean,
// median, p95, noise, A/B deltas) are the MCP server's job (src/server/src/gpu/); this side
// only collects.

#include "CoreMinimal.h"
#include "Json.h"

namespace MCPGpuProfile
{
	/**
	 * editor_gpu_sample {action: "start" | "read" | "cancel", ...}. Game thread.
	 *   start  {frames, warmup_frames, pass_breakdown, timeout_seconds, label} -> {sample_id, state, ...}
	 *   read   {sample_id} -> the state; once finished, the raw per-frame series
	 *   cancel {sample_id} -> stops it (a CSV capture it started is ended, not left running)
	 */
	TSharedPtr<FJsonObject> HandleGpuSample(const TSharedPtr<FJsonObject>& Params);

	/**
	 * The engine's counters for the LAST frame — the same sources `stat unit` draws — for
	 * editor_perf_snapshot `last_frame`. One frame, not a distribution. Game thread.
	 */
	TSharedRef<FJsonObject> DescribeLastFrame();
}
