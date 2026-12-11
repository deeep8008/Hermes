import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { consumeEndpointToken } from '../redis/rateLimiter.js';
import { signWebhookPayload } from '../security/hmac.js';
import { assertSafeWebhookUrl } from '../security/ssrf.js';
import { classifyHttpResponse, computeRetryDelayMs } from './backoff.js';
import {
  type ClaimedEvent,
  recordDeliveryFailure,
  recordDeliverySuccess,
  rescheduleRateLimited,
} from './claim.js';

const MAX_RESPONSE_SNIPPET_BYTES = 4096;

export interface DeliveryOptions {
  timeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  allowPrivateTargets?: boolean;
}

/**
 * Read up to `maxBytes` from a Response body stream and cancel the rest so a
 * slow or oversized receiver response cannot exhaust worker memory.
 */
async function readCappedSnippet(
  response: Response,
  maxBytes: number = MAX_RESPONSE_SNIPPET_BYTES,
): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;

      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }

      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch {
    // Ignore stream read errors when capturing optional diagnostic snippet.
  } finally {
    reader.releaseLock();
  }

  if (totalBytes === 0) return null;
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Execute a single claimed webhook delivery:
 * 1. Validate endpoint state & SSRF target safety.
 * 2. Check per-endpoint Redis token-bucket rate limit.
 * 3. Sign payload with HMAC-SHA256 and POST with timeout.
 * 4. Record outcome in `delivery_logs` and transition `events` state.
 */
export async function deliverEvent(
  event: ClaimedEvent,
  redis: Redis,
  options: DeliveryOptions = {},
): Promise<'delivered' | 'retrying' | 'dead_letter' | 'rate_limited'> {
  const timeoutMs = options.timeoutMs ?? env.DELIVERY_TIMEOUT_MS;
  const allowPrivateTargets =
    options.allowPrivateTargets ?? env.ALLOW_PRIVATE_NETWORK_TARGETS;
  const nextAttemptNumber = event.attempts + 1;

  if (!event.endpoint_is_active) {
    await recordDeliveryFailure({
      eventId: event.id,
      endpointId: event.endpoint_id,
      attemptNumber: nextAttemptNumber,
      maxAttempts: event.max_attempts,
      httpStatus: null,
      responseSnippet: null,
      errorMessage: 'Endpoint is inactive',
      latencyMs: 0,
      permanentFailure: true,
      retryDelayMs: 0,
    });
    return 'dead_letter';
  }

  try {
    await assertSafeWebhookUrl(event.endpoint_url, allowPrivateTargets);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Blocked target URL';
    await recordDeliveryFailure({
      eventId: event.id,
      endpointId: event.endpoint_id,
      attemptNumber: nextAttemptNumber,
      maxAttempts: event.max_attempts,
      httpStatus: null,
      responseSnippet: null,
      errorMessage: message,
      latencyMs: 0,
      permanentFailure: true,
      retryDelayMs: 0,
    });
    return 'dead_letter';
  }

  const rateLimit = await consumeEndpointToken(
    redis,
    event.endpoint_id,
    event.rate_limit_per_sec,
    event.rate_limit_burst,
  );

  if (!rateLimit.allowed) {
    await rescheduleRateLimited(event.id, Math.max(50, rateLimit.retryAfterMs));
    if (env.NODE_ENV !== 'test') {
      console.log(
        `[worker] event=${event.id} status=rate_limited retry_after=${rateLimit.retryAfterMs}ms`,
      );
    }
    return 'rate_limited';
  }

  const rawBody = JSON.stringify({
    id: event.id,
    event_type: event.event_type,
    created_at: event.created_at,
    payload: event.payload,
  });

  const timestampSec = Math.floor(Date.now() / 1000);
  const signature = signWebhookPayload(
    event.endpoint_secret,
    timestampSec,
    rawBody,
  );

  const startedAt = performance.now();

  try {
    const response = await fetch(event.endpoint_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Hermes-Webhook/0.1',
        'X-Hermes-Event-Id': event.id,
        'X-Hermes-Event-Type': event.event_type,
        'X-Hermes-Delivery-Attempt': String(nextAttemptNumber),
        'X-Hermes-Signature': signature,
      },
      body: rawBody,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    const snippet = await readCappedSnippet(response);
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const outcome = classifyHttpResponse(response.status);

    if (outcome === 'delivered') {
      await recordDeliverySuccess({
        eventId: event.id,
        endpointId: event.endpoint_id,
        attemptNumber: nextAttemptNumber,
        httpStatus: response.status,
        responseSnippet: snippet,
        latencyMs,
      });
      if (env.NODE_ENV !== 'test') {
        console.log(
          `[worker] event=${event.id} attempt=${nextAttemptNumber} status=delivered http=${response.status} latency=${latencyMs}ms`,
        );
      }
      return 'delivered';
    }

    const permanentFailure = outcome === 'permanent_failure';
    const retryDelayMs = permanentFailure
      ? 0
      : computeRetryDelayMs(nextAttemptNumber, {
          baseDelayMs: options.baseBackoffMs,
          maxDelayMs: options.maxBackoffMs,
          retryAfterHeader: response.headers.get('retry-after'),
        });

    const nextState = await recordDeliveryFailure({
      eventId: event.id,
      endpointId: event.endpoint_id,
      attemptNumber: nextAttemptNumber,
      maxAttempts: event.max_attempts,
      httpStatus: response.status,
      responseSnippet: snippet,
      errorMessage: `HTTP ${response.status}`,
      latencyMs,
      permanentFailure,
      retryDelayMs,
    });
    if (env.NODE_ENV !== 'test') {
      console.log(
        `[worker] event=${event.id} attempt=${nextAttemptNumber} status=${nextState} http=${response.status} latency=${latencyMs}ms`,
      );
    }
    return nextState;
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const message =
      err instanceof Error ? `${err.name}: ${err.message}` : 'Network error';

    const retryDelayMs = computeRetryDelayMs(nextAttemptNumber, {
      baseDelayMs: options.baseBackoffMs,
      maxDelayMs: options.maxBackoffMs,
    });

    const nextState = await recordDeliveryFailure({
      eventId: event.id,
      endpointId: event.endpoint_id,
      attemptNumber: nextAttemptNumber,
      maxAttempts: event.max_attempts,
      httpStatus: null,
      responseSnippet: null,
      errorMessage: message,
      latencyMs,
      permanentFailure: false,
      retryDelayMs,
    });
    if (env.NODE_ENV !== 'test') {
      console.log(
        `[worker] event=${event.id} attempt=${nextAttemptNumber} status=${nextState} error="${message}" latency=${latencyMs}ms`,
      );
    }
    return nextState;
  }
}
