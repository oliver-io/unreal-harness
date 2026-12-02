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
  transportFailure,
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

/**
 * GAP-129 — transport failures (no HTTP status) are retried with the same budget, and the final
 * error says "transport" distinctly from a provider status. Error shapes are the ones Bun 1.3's
 * fetch actually throws (probed: closed socket → code "ECONNRESET", refused / DNS → "ConnectionRefused",
 * AbortSignal.timeout → DOMException "TimeoutError") plus Node/undici's `TypeError: fetch failed`.
 */
const bunClosed = () =>
  Object.assign(
    new Error("The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"),
    { code: "ECONNRESET" },
  );
const bunRefused = () =>
  Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ConnectionRefused" });
const timeoutErr = () => new DOMException("The operation timed out.", "TimeoutError");
const undiciFetchFailed = () =>
  new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
const dnsFailed = () => Object.assign(new Error("getaddrinfo EAI_AGAIN generativelanguage.googleapis.com"), { code: "EAI_AGAIN" });

describe("transport failures (GAP-129)", () => {
  test("classification", () => {
    expect(transportFailure(bunClosed())).toBe("ECONNRESET");
    expect(transportFailure(bunRefused())).toBe("ConnectionRefused");
    expect(transportFailure(timeoutErr())).toBe("TimeoutError");
    expect(transportFailure(new DOMException("aborted", "AbortError"))).toBe("AbortError");
    expect(transportFailure(undiciFetchFailed())).toBe("UND_ERR_SOCKET");
    expect(transportFailure(new TypeError("fetch failed"))).toBe("network");
    expect(transportFailure(new Error("socket hang up"))).toBe("network");
    expect(transportFailure(dnsFailed())).toBe("EAI_AGAIN");
    // not transport: a provider status (even with a socket-ish message), a parse error, a plain bug
    expect(transportFailure(Object.assign(bunClosed(), { status: 400 }))).toBeNull();
    expect(transportFailure(new SyntaxError("Unexpected token < in JSON"))).toBeNull();
    expect(transportFailure(new Error("Failed to upload file: Upload status is not finalized."))).toBeNull();
    expect(transportFailure(new Error("boom"))).toBeNull();
    // DOMException's numeric `code` (23) is not an HTTP status
    expect(providerStatus(timeoutErr())).toBeNull();
  });

  for (const [label, make] of [
    ["closed socket", bunClosed],
    ["refused", bunRefused],
    ["timeout", timeoutErr],
    ["undici fetch failed", undiciFetchFailed],
    ["dns", dnsFailed],
  ] as const) {
    test(`${label} twice then success: retried with the same backoff`, async () => {
      const { waits, opts } = recorder();
      let calls = 0;
      const seen: unknown[] = [];
      const out = await withProviderRetry("generateContent", async () => {
        calls++;
        if (calls < 3) throw make();
        return "ok";
      }, { ...opts, onRetry: (i) => seen.push(i.kind) });
      expect(out).toBe("ok");
      expect(calls).toBe(3);
      expect(waits).toEqual([1000, 2000]);
      expect(seen).toEqual(["transport", "transport"]);
    });
  }

  test("persistent transport failure: same 4-attempt budget, kind transport, no status", async () => {
    const { waits, opts } = recorder();
    let calls = 0;
    const err = await withProviderRetry("generateContent", async () => {
      calls++;
      throw bunClosed();
    }, opts).catch((e) => e);
    expect(calls).toBe(4);
    expect(waits.length).toBe(3);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.kind).toBe("transport");
    expect(err.transport).toBe("ECONNRESET");
    expect(err.status).toBeNull();
    expect(err.transient).toBe(true);
    expect(err.message).toMatch(/generateContent failed with a transport failure \(ECONNRESET, no HTTP response\) after 4 attempts/);
  });

  test("transport then 503: the final error reports the LAST failure (status)", async () => {
    const { opts } = recorder();
    let calls = 0;
    const err = await withProviderRetry("x", async () => {
      calls++;
      throw calls < 4 ? bunClosed() : apiError(503);
    }, opts).catch((e) => e);
    expect(err.kind).toBe("status");
    expect(err.status).toBe(503);
  });

  test("a non-transport, non-status error is not retried (kind other)", async () => {
    const { waits, opts } = recorder();
    let calls = 0;
    const err = await withProviderRetry("x", async () => {
      calls++;
      throw new SyntaxError("Unexpected end of JSON input");
    }, opts).catch((e) => e);
    expect(calls).toBe(1);
    expect(waits).toEqual([]);
    expect(err.kind).toBe("other");
    expect(err.transient).toBe(false);
  });
});

/**
 * A fake Files API that remembers uploaded names. `uploadPlan` scripts each upload call:
 * "ok" = lands and answers; "lost" = LANDS server-side but the response is lost (socket closed);
 * "fail" = socket closed before anything landed; "conflict" = 409 (name exists).
 */
function fakeFiles(uploadPlan: ("ok" | "lost" | "fail" | "conflict")[], genFailures = 0) {
  const stored = new Map<string, { name: string; state: string; uri: string }>();
  const uploadNames: (string | undefined)[] = [];
  const deleted: string[] = [];
  let uploads = 0;
  let gen = 0;
  const client = {
    files: {
      upload: async ({ config }: { config: { name?: string } }) => {
        const step = uploadPlan[uploads++] ?? "ok";
        uploadNames.push(config.name);
        const f = { name: config.name ?? "files/generated", state: "ACTIVE", uri: "gs://x" };
        if (step === "conflict") throw apiError(409, "ALREADY_EXISTS");
        if (step === "fail") throw bunClosed();
        stored.set(f.name, f);
        if (step === "lost") throw bunClosed();
        return f;
      },
      get: async ({ name }: { name: string }) => {
        const f = stored.get(name);
        if (!f) throw apiError(403, "not found or no permission");
        return f;
      },
      delete: async ({ name }: { name: string }) => {
        deleted.push(name);
        stored.delete(name);
      },
    },
    models: {
      generateContent: async () => {
        gen++;
        if (gen <= genFailures) throw bunClosed();
        return { text: JSON.stringify({ verdict: "matches", summary: "fine", divergences: [] }) };
      },
    },
  } as unknown as GenAIClient;
  return { client, stored, uploadNames, deleted, uploads: () => uploads, gens: () => gen };
}

describe("GoogleGenAIAnalyzer upload is safe to retry (GAP-129)", () => {
  test("the upload uses a client-chosen files/mcpvid-<hex> name (≤ 40-char id)", async () => {
    const f = fakeFiles(["ok"]);
    const a = new GoogleGenAIAnalyzer("k", () => f.client, recorder().opts);
    await a.analyze("clip.mp4", { expectedBehavior: "x" });
    expect(f.uploadNames[0]).toMatch(/^files\/mcpvid-[0-9a-f]{32}$/);
    expect(f.uploadNames[0]!.length - "files/".length).toBeLessThanOrEqual(40);
    expect(f.deleted).toEqual([f.uploadNames[0]!]);
    expect(f.stored.size).toBe(0);
  });

  test("upload landed but its response was lost: the retry reuses it, no second upload, no orphan", async () => {
    const f = fakeFiles(["lost"]);
    const a = new GoogleGenAIAnalyzer("k", () => f.client, recorder().opts);
    const r = await a.analyze("clip.mp4", { expectedBehavior: "x" });
    expect(r.verdict).toBe("matches");
    expect(f.uploads()).toBe(1);
    expect(f.stored.size).toBe(0); // deleted after analysis
  });

  test("socket closed before anything landed: re-uploads under the same name", async () => {
    const f = fakeFiles(["fail", "fail", "ok"]);
    const a = new GoogleGenAIAnalyzer("k", () => f.client, recorder().opts);
    const r = await a.analyze("clip.mp4", { expectedBehavior: "x" });
    expect(r.verdict).toBe("matches");
    expect(f.uploads()).toBe(3);
    expect(new Set(f.uploadNames).size).toBe(1);
    expect(f.stored.size).toBe(0);
  });

  test("409 on a re-upload means the earlier attempt landed: fetch it instead of failing", async () => {
    const f = fakeFiles(["fail", "conflict"]);
    // the first "fail" did not store; make the conflict path find the file
    const a = new GoogleGenAIAnalyzer("k", () => f.client, recorder().opts);
    const origGet = (f.client.files as any).get;
    let probes = 0;
    (f.client.files as any).get = async (p: { name: string }) => {
      probes++;
      if (probes === 2) f.stored.set(p.name, { name: p.name, state: "ACTIVE", uri: "gs://x" });
      return origGet(p);
    };
    const r = await a.analyze("clip.mp4", { expectedBehavior: "x" });
    expect(r.verdict).toBe("matches");
    expect(f.uploads()).toBe(2);
    expect(f.stored.size).toBe(0);
  });

  test("upload fails every attempt: still a delete by the chosen name, transport error envelope", async () => {
    const f = fakeFiles(["fail", "fail", "lost"]);
    const a = new GoogleGenAIAnalyzer("k", () => f.client, { ...recorder().opts, attempts: 3 });
    const err = await a.analyze("clip.mp4", { expectedBehavior: "x" }).catch((e) => e);
    expect(f.uploads()).toBe(3);
    expect(f.deleted).toEqual([f.uploadNames[0]!]);
    expect(f.stored.size).toBe(0); // the copy that landed on the last attempt is cleaned up
    const env = videoAnalysisError(err, "clip.mp4") as any;
    expect(env.error_code).toBe("engine_busy");
    expect(env.result.failure).toBe("transport");
    expect(env.result.transport_error).toBe("ECONNRESET");
    expect(env.result.provider_status).toBeNull();
    expect(env.result.attempts).toBe(3);
    expect(env.result.provider_call).toBe("file upload");
    expect(env.error_hint).toMatch(/without an HTTP response/);
  });

  test("generateContent socket closed once: retried, analysis succeeds", async () => {
    const f = fakeFiles(["ok"], 1);
    const a = new GoogleGenAIAnalyzer("k", () => f.client, recorder().opts);
    const r = await a.analyze("clip.mp4", { expectedBehavior: "x" });
    expect(r.verdict).toBe("matches");
    expect(f.gens()).toBe(2);
  });

  test("status envelope keeps failure: provider_status", () => {
    const env = videoAnalysisError(new ProviderError("x", 503, 4, "generateContent"), "c.mp4") as any;
    expect(env.error_code).toBe("engine_busy");
    expect(env.result.failure).toBe("provider_status");
    expect(env.result.transport_error).toBeUndefined();
  });
});
