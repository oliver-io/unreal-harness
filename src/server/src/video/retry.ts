/**
 * Bounded retry with exponential backoff + full jitter for video-provider calls (GAP-128, GAP-129).
 *
 * Two kinds of transient failure are retried, with the same attempt budget and backoff:
 *   - provider status: HTTP 408, 429 and 5xx (an `ApiError`'s numeric `status` — `@google/genai`);
 *   - transport (GAP-129): the request never got an HTTP answer — connection reset / socket closed
 *     (Bun: `code: "ECONNRESET"`, "The socket connection was closed unexpectedly"), refused / unable
 *     to connect (Bun: `"ConnectionRefused"`, also what Bun reports for a DNS failure), socket hang-up,
 *     undici `TypeError: fetch failed` with a socket `cause`, DNS (`ENOTFOUND`, `EAI_AGAIN`), and a
 *     timeout / abort (`TimeoutError`, `AbortError` — the SDK aborts only on its own `httpOptions.timeout`).
 * Not retried: any other 4xx (a bad request, a bad key, a missing file will not get better) and
 * errors that are neither (an SDK protocol error, a JSON parse error, a bug). When the call gives up,
 * the error thrown is a {@link ProviderError} whose `kind` says WHICH failure it was ("status" with
 * the LAST provider status, "transport" with the LAST transport code, or "other") plus the attempt
 * count, so the caller can surface "transport failure (ECONNRESET) after 4 attempts" distinctly from
 * "provider status 503 after 4 attempts".
 *
 * Idempotency is the caller's concern: `withProviderRetry` re-runs `fn` as given. The analyzer makes
 * its upload safe to repeat (a client-chosen file name, probed before re-uploading — analyzer.ts).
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
  /** Called before each wait (for logging). `status` is null for a transport failure. */
  onRetry?: (info: {
    attempt: number;
    kind: FailureKind;
    status: number | null;
    transport: string | null;
    delayMs: number;
    what: string;
  }) => void;
}

/** What a failed provider call failed with. */
export type FailureKind = "status" | "transport" | "other";

export class ProviderError extends Error {
  constructor(
    message: string,
    /** The LAST provider HTTP status, or null when the last failure had none (transport / other). */
    readonly status: number | null,
    readonly attempts: number,
    readonly what: string,
    /** "status" (provider answered with an HTTP error), "transport" (no HTTP answer), or "other". */
    readonly kind: FailureKind = status !== null ? "status" : "other",
    /** For kind "transport": the code / name that classified it (e.g. "ECONNRESET", "TimeoutError"). */
    readonly transport: string | null = null,
  ) {
    super(message);
    this.name = "ProviderError";
  }

  /** True when the failure was transient (a retryable status, or transport) — "retry later". */
  get transient(): boolean {
    return this.kind === "transport" || isRetryableStatus(this.status);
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

/** Error codes (Node/undici errno codes and Bun's fetch codes) that mean "no HTTP answer, transient". */
const TRANSPORT_CODES = new Set([
  // Node / libuv errno
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "ESOCKETTIMEDOUT",
  "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ENETDOWN", "ENETRESET", "EHOSTUNREACH", "EHOSTDOWN",
  // undici (Node fetch)
  "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  // Bun fetch
  "ConnectionClosed", "ConnectionRefused", "ConnectionReset", "FailedToOpenSocket", "UnableToConnect",
]);

/** Error names that mean the request timed out / was aborted before an HTTP answer. */
const TRANSPORT_NAMES = new Set(["TimeoutError", "AbortError", "ConnectTimeoutError", "SocketError"]);

/** Messages of transport failures that carry no usable code. */
const TRANSPORT_MESSAGE =
  /socket (connection )?(was )?closed|socket hang ?up|other side closed|fetch failed|network (error|connection was lost)|connection (was )?(reset|refused|closed)|unable to connect/i;

/**
 * The transport-failure label of an error (its code or name, or "network" for a message-only match),
 * or null when it is not a transport failure. An error WITH a provider status is never transport.
 * Follows the `cause` chain (undici wraps the socket error in `TypeError: fetch failed`).
 */
export function transportFailure(err: unknown): string | null {
  if (providerStatus(err) !== null) return null;
  const chain: { code?: unknown; name?: unknown; message?: unknown }[] = [];
  for (let e: unknown = err; chain.length < 5 && e && typeof e === "object"; e = (e as { cause?: unknown }).cause) {
    chain.push(e as { code?: unknown; name?: unknown; message?: unknown });
  }
  // A specific code / name anywhere in the chain beats a generic message ("fetch failed").
  for (const { code, name } of chain) {
    if (typeof code === "string" && TRANSPORT_CODES.has(code)) return code;
    if (typeof name === "string" && TRANSPORT_NAMES.has(name)) return name;
  }
  for (const { message } of chain) {
    if (typeof message === "string" && TRANSPORT_MESSAGE.test(message)) return "network";
  }
  return null;
}

/** Full-jitter backoff ceiling for retry n (1-based): min(max, base·2^(n-1)); the wait is random·ceiling. */
export function backoffDelay(retry: number, base: number, max: number, random: () => number): number {
  const ceiling = Math.min(max, base * 2 ** (retry - 1));
  return Math.round(random() * ceiling);
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Run `fn`, retrying transient provider failures (retryable status or transport). `what` names the
 * call in errors ("generateContent"). `fn` receives the 1-based attempt number.
 */
export async function withProviderRetry<T>(
  what: string,
  fn: (attempt: number) => Promise<T>,
  opts: RetryOptions = {},
): Promise<T> {
  const attempts = Math.max(1, opts.attempts ?? 4);
  const base = opts.baseDelayMs ?? 2000;
  const max = opts.maxDelayMs ?? 20000;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      last = err;
      const status = providerStatus(err);
      const transport = transportFailure(err);
      const kind: FailureKind = status !== null ? "status" : transport !== null ? "transport" : "other";
      const retryable = kind === "transport" || isRetryableStatus(status);
      if (!retryable || attempt === attempts) {
        const msg = err instanceof Error ? err.message : String(err);
        const why =
          kind === "status" ? ` with provider status ${status}` :
          kind === "transport" ? ` with a transport failure (${transport}, no HTTP response)` : "";
        throw new ProviderError(
          `${what} failed${why}${attempt > 1 ? ` after ${attempt} attempts` : ""}: ${msg}`,
          status,
          attempt,
          what,
          kind,
          transport,
        );
      }
      const delayMs = backoffDelay(attempt, base, max, random);
      opts.onRetry?.({ attempt, kind, status, transport, delayMs, what });
      await sleep(delayMs);
    }
  }
  // Unreachable: the loop either returns or throws.
  throw last;
}
