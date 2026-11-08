/**
 * The single HTTP client every connector uses.
 *
 * Each platform API fails in its own way — Meta throttles with a JSON error body,
 * Shopify returns 200 with an `errors` array, Shiprocket expires tokens silently.
 * Rather than scatter that handling across connectors, everything funnels through
 * here and comes out as either a typed result or a ConnectorError that names the
 * platform, so a failure in one connector can be caught and isolated instead of
 * taking down the whole dashboard response.
 */

import { assertReadOnly } from "@/lib/http/read-only";

export type Platform = string;

export class ConnectorError extends Error {
  readonly platform: Platform;
  readonly status: number | null;
  readonly retryable: boolean;
  readonly detail: string | null;

  constructor(options: {
    platform: Platform;
    message: string;
    status?: number | null;
    retryable?: boolean;
    detail?: string | null;
    cause?: unknown;
  }) {
    super(`[${options.platform}] ${options.message}`, { cause: options.cause });
    this.name = "ConnectorError";
    this.platform = options.platform;
    this.status = options.status ?? null;
    this.retryable = options.retryable ?? false;
    this.detail = options.detail ?? null;
  }
}

export type RequestOptions = {
  platform: Platform;
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string | Record<string, unknown>;
  /** Per-attempt budget. The total across retries can exceed this. */
  timeoutMs?: number;
  /** Total attempts including the first. 1 disables retrying. */
  attempts?: number;
  /** Treat these statuses as retryable in addition to the defaults. */
  retryOn?: number[];
  signal?: AbortSignal;
};

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_ATTEMPTS = 3;
/** 408 timeout, 425 too early, 429 throttled, 5xx server. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Backoff with full jitter. Without jitter, several connectors that fail at the
 * same moment retry in lockstep and hit the same rate limit again together.
 */
function backoffMs(attempt: number): number {
  const ceiling = Math.min(8_000, 400 * 2 ** (attempt - 1));
  return Math.round(Math.random() * ceiling);
}

/** Honours a server's Retry-After, in either seconds or HTTP-date form. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.min(30_000, seconds * 1_000);
  const date = Date.parse(header);
  if (Number.isFinite(date)) return Math.min(30_000, Math.max(0, date - Date.now()));
  return null;
}

/**
 * Performs an HTTP request with timeout, retry, and normalised errors.
 *
 * Holds the only outbound `fetch` in the codebase, which is what makes the
 * read-only guarantee enforceable: every connector reaches the network through
 * here, so one check covers all of them, including ones not written yet.
 */
export async function request(options: RequestOptions): Promise<Response> {
  /*
   * Refused before anything else, including before the retry loop.
   *
   * Placed here rather than in each connector so a new connector cannot
   * forget it, and before the retry so a blocked call is never attempted
   * four times. External platforms are read-only: AIRTH reads them and
   * writes only to its own database.
   */
  assertReadOnly(options);

  const {
    platform,
    url,
    method = "GET",
    headers = {},
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    attempts = DEFAULT_ATTEMPTS,
    retryOn = [],
    signal,
  } = options;

  const retryable = new Set([...RETRYABLE_STATUS, ...retryOn]);
  const payload =
    body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const requestHeaders =
    payload !== undefined && typeof body !== "string"
      ? { "content-type": "application/json", ...headers }
      : headers;

  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    // A fresh timeout per attempt, combined with any caller-supplied signal so an
    // abandoned request cancels in-flight work rather than running to completion.
    const timeout = AbortSignal.timeout(timeoutMs);
    const composite = signal ? AbortSignal.any([timeout, signal]) : timeout;

    try {
      const response = await fetch(url, {
        method,
        headers: requestHeaders,
        body: payload,
        cache: "no-store",
        signal: composite,
      });

      if (response.ok) return response;

      const shouldRetry = retryable.has(response.status) && attempt < attempts;
      if (!shouldRetry) {
        const detail = await response.text().catch(() => null);
        throw new ConnectorError({
          platform,
          message: `HTTP ${response.status} ${response.statusText}`.trim(),
          status: response.status,
          retryable: retryable.has(response.status),
          detail: detail ? detail.slice(0, 500) : null,
        });
      }

      const wait = retryAfterMs(response.headers.get("retry-after")) ?? backoffMs(attempt);
      await sleep(wait);
      lastError = new ConnectorError({
        platform,
        message: `HTTP ${response.status}`,
        status: response.status,
        retryable: true,
      });
      continue;
    } catch (error) {
      if (error instanceof ConnectorError) throw error;

      // The caller cancelled deliberately — do not burn the remaining attempts.
      if (signal?.aborted) {
        throw new ConnectorError({
          platform,
          message: "Request cancelled.",
          retryable: false,
          cause: error,
        });
      }

      const timedOut = error instanceof DOMException && error.name === "TimeoutError";
      lastError = error;

      if (attempt >= attempts) {
        throw new ConnectorError({
          platform,
          message: timedOut ? `Timed out after ${timeoutMs}ms.` : "Network request failed.",
          retryable: true,
          cause: error,
        });
      }
      await sleep(backoffMs(attempt));
    }
  }

  throw new ConnectorError({
    platform,
    message: "Exhausted all retry attempts.",
    retryable: true,
    cause: lastError,
  });
}

/** Requests and parses JSON, turning malformed bodies into a typed error. */
export async function requestJson<T>(options: RequestOptions): Promise<T> {
  const response = await request(options);
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new ConnectorError({
      platform: options.platform,
      message: "Response was not valid JSON.",
      detail: text.slice(0, 500),
      cause: error,
    });
  }
}

/**
 * Runs tasks with a ceiling on how many are in flight at once.
 *
 * Meta and Google Ads both reject bursts, and a serverless function has a narrow
 * CPU allowance, so unbounded Promise.all over hundreds of date windows is the
 * fastest route to a rate-limit ban.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const ceiling = Math.max(1, Math.min(limit, items.length));
  const results = new Array<R>(items.length);
  let cursor = 0;

  const workers = Array.from({ length: ceiling }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await task(items[index], index);
    }
  });

  await Promise.all(workers);
  return results;
}

/**
 * Runs tasks concurrently and reports failures instead of throwing, so one dead
 * connector cannot empty the dashboard. Callers decide what a partial result means.
 */
export type Settled<R> =
  | { ok: true; value: R }
  | { ok: false; error: ConnectorError };

export async function settleWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<Settled<R>[]> {
  return mapWithConcurrency(items, limit, async (item, index) => {
    try {
      return { ok: true as const, value: await task(item, index) };
    } catch (error) {
      return {
        ok: false as const,
        error:
          error instanceof ConnectorError
            ? error
            : new ConnectorError({
                platform: "unknown",
                message: error instanceof Error ? error.message : "Unknown failure.",
                cause: error,
              }),
      };
    }
  });
}
