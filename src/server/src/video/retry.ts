/**
 * Bounded retry with exponential backoff + full jitter for video-provider calls (GAP-128).
 *
 * The provider answers transient overload with HTTP 503 / 429 / 5xx; before this, one such answer
 * failed the whole `video_analyze`. Retried: 408, 429 and 5xx (an `ApiError`'s numeric `status`
 * — `@google/genai`). Not retried: any other 4xx (a bad request, a bad key, a missing file will
 * not get better) and errors without a status. When every attempt fails, the error thrown is a
 * {@link ProviderError} carrying the LAST provider status and the attempt count, so the caller
 * can surface "provider status 503 after 4 attempts" instead of a bare message.
 */

export interface RetryOptions {
  /** Total attempts including the first (default 4). */
  attempts?: number;
  /** First backoff ceiling in ms (default 2000); doubles each retry. */
  baseDelayMs?: number;
  /** Largest backoff ceiling in ms (default 20000). */
  maxDelayMs?: number;
  /** Test hooks. */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Called before each wait (for logging). */
  onRetry?: (info: { attempt: number; status: number; delayMs: number; what: string }) => void;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly attempts: number,
    readonly what: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/** The HTTP status of a provider error, or null when it has none. */
export function providerStatus(err: unknown): number | null {
  if (err && typeof err === "object") {
    const s = (err as { status?: unknown }).status;
    if (typeof s === "number" && Number.isFinite(s)) return s;
    const code = (err as { code?: unknown }).code;
    if (typeof code === "number" && code >= 400 && code < 600) return code;
  }
  return null;
}

export function isRetryableStatus(status: number | null): boolean {
  return status !== null && (status === 408 || status === 429 || (status >= 500 && status < 600));
}

/** Full-jitter backoff ceiling for retry n (1-based): min(max, base·2^(n-1)); the wait is random·ceiling. */
export function backoffDelay(retry: number, base: number, max: number, random: () => number): number {
  const ceiling = Math.min(max, base * 2 ** (retry - 1));
  return Math.round(random() * ceiling);
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Run `fn`, retrying transient provider failures. `what` names the call in errors ("generateContent"). */
export async function withProviderRetry<T>(what: string, fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const base = opts.baseDelayMs ?? 2000;
  const max = opts.maxDelayMs ?? 20000;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      const status = providerStatus(err);
      if (!isRetryableStatus(status) || attempt === attempts) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ProviderError(
          `${what} failed${status !== null ? ` with provider status ${status}` : ""}` +
            `${attempt > 1 ? ` after ${attempt} attempts` : ""}: ${msg}`,
          status,
          attempt,
          what,
        );
      }
      const delayMs = backoffDelay(attempt, base, max, random);
      opts.onRetry?.({ attempt, status: status!, delayMs, what });
      await sleep(delayMs);
    }
  }
  // Unreachable: the loop either returns or throws.
  throw last;
}
