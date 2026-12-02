/**
 * GAP-128 — video_analyze retries transient provider failures (HTTP 408 / 429 / 5xx) with bounded
 * exponential backoff + full jitter, and surfaces the final provider status when it gives up.
 * The provider is mocked: no network, no key.
 */

import { describe, expect, test } from "bun:test";
import {
  backoffDelay,
  isRetryableStatus,
  providerStatus,
  ProviderError,
  withProviderRetry,
} from "../src/video/retry.ts";
import { GoogleGenAIAnalyzer, type GenAIClient } from "../src/video/analyzer.ts";
import { videoAnalysisError } from "../src/domains/video.ts";

const apiError = (status: number, message = `HTTP ${status}`) => Object.assign(new Error(message), { status });

function recorder() {
  const waits: number[] = [];
  return { waits, opts: { sleep: async (ms: number) => void waits.push(ms), random: () => 0.5 } };
}

describe("retry policy", () => {
  test("which statuses are retried", () => {
    for (const s of [408, 429, 500, 502, 503, 504]) expect(isRetryableStatus(s)).toBe(true);
    for (const s of [400, 401, 403, 404, 413, null]) expect(isRetryableStatus(s as number | null)).toBe(false);
    expect(providerStatus(apiError(503))).toBe(503);
    expect(providerStatus({ code: 429 })).toBe(429);
    expect(providerStatus(new Error("x"))).toBeNull();
  });

  test("backoff: exponential ceiling, capped, full jitter", () => {
    expect(backoffDelay(1, 2000, 20000, () => 1)).toBe(2000);
    expect(backoffDelay(2, 2000, 20000, () => 1)).toBe(4000);
    expect(backoffDelay(5, 2000, 20000, () => 1)).toBe(20000);
    expect(backoffDelay(3, 2000, 20000, () => 0)).toBe(0);
    expect(backoffDelay(3, 2000, 20000, () => 0.25)).toBe(2000);
  });

  test("503 twice then success: returns, waits twice with growing jittered delays", async () => {
    const { waits, opts } = recorder();
    let calls = 0;
    const out = await withProviderRetry("generateContent", async () => {
      calls++;
      if (calls < 3) throw apiError(503);
      return "ok";
    }, opts);
    expect(out).toBe("ok");
    expect(calls).toBe(3);
    expect(waits).toEqual([1000, 2000]);
  });

  test("persistent 503: bounded attempts, ProviderError with the final status", async () => {
    const { waits, opts } = recorder();
    let calls = 0;
    const err = await withProviderRetry("generateContent", async () => {
      calls++;
      throw apiError(calls === 4 ? 504 : 503);
    }, { ...opts, attempts: 4 }).catch((e) => e);
    expect(calls).toBe(4);
    expect(waits.length).toBe(3);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.status).toBe(504);
    expect(err.attempts).toBe(4);
    expect(err.message).toMatch(/generateContent failed with provider status 504 after 4 attempts/);
  });

  test("a 400 is not retried", async () => {
    const { waits, opts } = recorder();
    let calls = 0;
    const err = await withProviderRetry("generateContent", async () => {
      calls++;
      throw apiError(400, "bad request");
    }, opts).catch((e) => e);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(/provider status 400: bad request/);
  });
});

/** A fake @google/genai client: upload/get succeed, generateContent fails `failures` times with `status`. */
function fakeClient(failures: number, status: number) {
  let gen = 0;
  const deleted: string[] = [];
  const client = {
    files: {
      upload: async () => ({ name: "files/abc", state: "ACTIVE", uri: "gs://x" }),
      get: async () => ({ name: "files/abc", state: "ACTIVE", uri: "gs://x" }),
      delete: async ({ name }: { name: string }) => void deleted.push(name),
    },
    models: {
      generateContent: async () => {
        gen++;
        if (gen <= failures) throw apiError(status);
        return { text: JSON.stringify({ verdict: "matches", summary: "fine", divergences: [] }) };
      },
    },
  } as unknown as GenAIClient;
  return { client, calls: () => gen, deleted };
}

describe("GoogleGenAIAnalyzer with a mocked provider", () => {
  test("generateContent 503 then success: the analysis succeeds", async () => {
    const f = fakeClient(1, 503);
    const { opts } = recorder();
    const a = new GoogleGenAIAnalyzer("k", () => f.client, opts);
    const r = await a.analyze("clip.mp4", { expectedBehavior: "x" });
    expect(r.verdict).toBe("matches");
    expect(f.calls()).toBe(2);
    expect(f.deleted).toEqual(["files/abc"]);
  });

  test("persistent 503: the tool error carries provider_status / attempts and is engine_busy", async () => {
    const f = fakeClient(99, 503);
    const { opts } = recorder();
    const a = new GoogleGenAIAnalyzer("k", () => f.client, { ...opts, attempts: 3 });
    const err = await a.analyze("clip.mp4", { expectedBehavior: "x" }).catch((e) => e);
    expect(f.calls()).toBe(3);
    expect(f.deleted).toEqual(["files/abc"]); // the transient upload is still cleaned up
    const env = videoAnalysisError(err, "clip.mp4") as any;
    expect(env.status).toBe("error");
    expect(env.error_code).toBe("engine_busy");
    expect(env.result.provider_status).toBe(503);
    expect(env.result.attempts).toBe(3);
    expect(env.result.provider_call).toBe("generateContent");
    expect(env.error).toMatch(/provider status 503 after 3 attempts/);
  });

  test("a non-provider failure stays internal", () => {
    const env = videoAnalysisError(new Error("boom"), "clip.mp4") as any;
    expect(env.error_code).toBe("internal");
    expect(env.result.provider_status).toBeUndefined();
  });
});
