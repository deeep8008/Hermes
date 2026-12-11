import { pool, withTransaction } from '../db/pool.js';
import type { EventRow } from '../api/routes/events.js';

export interface ClaimedEvent extends EventRow {
  endpoint_url: string;
  endpoint_secret: string;
  rate_limit_per_sec: number;
  rate_limit_burst: number;
  endpoint_is_active: boolean;
}

/**
 * Atomically claim due events (or expired processing leases) using `FOR UPDATE SKIP LOCKED`.
 * Releases the DB lock immediately after setting `status = 'processing'` and `locked_until`
 * so outbound HTTP calls never hold PostgreSQL connections open.
 */
export async function claimDueEvents(
  batchSize: number,
  leaseSeconds: number,
): Promise<ClaimedEvent[]> {
  if (batchSize <= 0) return [];

  const { rows } = await pool.query<ClaimedEvent>(
    `WITH due AS (
       SELECT id
       FROM events
       WHERE (status IN ('pending', 'retrying') AND next_attempt_at <= NOW())
          OR (status = 'processing' AND locked_until < NOW())
       ORDER BY next_attempt_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE events AS ev
     SET status = 'processing',
         locked_until = NOW() + make_interval(secs => $2)
     FROM due, endpoints AS ep
     WHERE ev.id = due.id
       AND ep.id = ev.endpoint_id
     RETURNING
       ev.*,
       ep.url AS endpoint_url,
       ep.secret AS endpoint_secret,
       ep.rate_limit_per_sec,
       ep.rate_limit_burst,
       ep.is_active AS endpoint_is_active`,
    [batchSize, leaseSeconds],
  );

  return rows;
}

/** Return a locally rate-limited event to `retrying` without consuming a failure attempt. */
export async function rescheduleRateLimited(
  eventId: string,
  delayMs: number,
): Promise<void> {
  const delaySec = Math.max(0.05, delayMs / 1000);
  await pool.query(
    `UPDATE events
     SET status = 'retrying',
         next_attempt_at = NOW() + make_interval(secs => $2),
         locked_until = NULL
     WHERE id = $1`,
    [eventId, delaySec],
  );
}

/** Persist a successful HTTP delivery log and mark the event `delivered`. */
export async function recordDeliverySuccess(params: {
  eventId: string;
  endpointId: string;
  attemptNumber: number;
  httpStatus: number;
  responseSnippet: string | null;
  latencyMs: number;
}): Promise<void> {
  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO delivery_logs (
         event_id, endpoint_id, attempt_number, http_status,
         response_snippet, error_message, latency_ms, succeeded
       ) VALUES ($1, $2, $3, $4, $5, NULL, $6, TRUE)`,
      [
        params.eventId,
        params.endpointId,
        params.attemptNumber,
        params.httpStatus,
        params.responseSnippet,
        params.latencyMs,
      ],
    );

    await client.query(
      `UPDATE events
       SET status = 'delivered',
           attempts = $2,
           delivered_at = NOW(),
           locked_until = NULL,
           last_error = NULL
       WHERE id = $1`,
      [params.eventId, params.attemptNumber],
    );
  });
}

/**
 * Persist a failed delivery attempt log and transition the event either to `retrying`
 * (with backoff delay) or `dead_letter` (on permanent failure or exhausted retries).
 */
export async function recordDeliveryFailure(params: {
  eventId: string;
  endpointId: string;
  attemptNumber: number;
  maxAttempts: number;
  httpStatus: number | null;
  responseSnippet: string | null;
  errorMessage: string;
  latencyMs: number;
  permanentFailure: boolean;
  retryDelayMs: number;
}): Promise<'retrying' | 'dead_letter'> {
  const exhausted = params.attemptNumber >= params.maxAttempts;
  const nextStatus: 'retrying' | 'dead_letter' =
    params.permanentFailure || exhausted ? 'dead_letter' : 'retrying';

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO delivery_logs (
         event_id, endpoint_id, attempt_number, http_status,
         response_snippet, error_message, latency_ms, succeeded
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE)`,
      [
        params.eventId,
        params.endpointId,
        params.attemptNumber,
        params.httpStatus,
        params.responseSnippet,
        params.errorMessage,
        params.latencyMs,
      ],
    );

    if (nextStatus === 'dead_letter') {
      await client.query(
        `UPDATE events
         SET status = 'dead_letter',
             attempts = $2,
             locked_until = NULL,
             last_error = $3
         WHERE id = $1`,
        [params.eventId, params.attemptNumber, params.errorMessage],
      );
    } else {
      const delaySec = Math.max(0.1, params.retryDelayMs / 1000);
      await client.query(
        `UPDATE events
         SET status = 'retrying',
             attempts = $2,
             next_attempt_at = NOW() + make_interval(secs => $3),
             locked_until = NULL,
             last_error = $4
         WHERE id = $1`,
        [params.eventId, params.attemptNumber, delaySec, params.errorMessage],
      );
    }
  });

  return nextStatus;
}
