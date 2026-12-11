const DEFAULT_BASE_DELAY_MS = 1000;
const DEFAULT_MAX_DELAY_MS = 300_000;

export type HttpOutcome = 'delivered' | 'retryable' | 'permanent_failure';

/** Classify an HTTP status code into delivered, retryable transient error, or permanent failure. */
export function classifyHttpResponse(status: number): HttpOutcome {
  if (status >= 200 && status < 300) {
    return 'delivered';
  }
  // 408 Request Timeout and 429 Too Many Requests are transient 4xx responses.
  if (status === 408 || status === 429 || status >= 500) {
    return 'retryable';
  }
  return 'permanent_failure';
}

/** Parse HTTP Retry-After header (seconds or HTTP-date) into milliseconds. */
export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return null;
}

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  retryAfterHeader?: string | null;
  random?: () => number;
  nowMs?: number;
}

/**
 * Compute retry delay using exponential backoff with equal jitter,
 * honoring a valid `Retry-After` header up to `maxDelayMs`.
 */
export function computeRetryDelayMs(
  attemptNumber: number,
  options: BackoffOptions = {},
): number {
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const rand = options.random ?? Math.random;

  const exponent = Math.max(0, attemptNumber - 1);
  const exponential = Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
  // Equal jitter: half deterministic floor + half random spread to avoid thundering herds.
  const jittered = Math.round(exponential / 2 + rand() * (exponential / 2));

  const retryAfterMs = parseRetryAfterMs(
    options.retryAfterHeader ?? null,
    options.nowMs,
  );
  if (retryAfterMs !== null && retryAfterMs > 0) {
    return Math.min(maxDelayMs, Math.max(jittered, retryAfterMs));
  }

  return Math.max(100, jittered);
}
