import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool, withTransaction } from '../../db/pool.js';
import { signalWorkerWakeup } from '../../redis/client.js';
import { ConflictError, NotFoundError } from '../errors.js';
import {
  createEventSchema,
  uuidParamsSchema,
  validateSchema,
} from '../schemas.js';

export interface EventRow {
  id: string;
  endpoint_id: string;
  idempotency_key: string;
  event_type: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'processing' | 'retrying' | 'delivered' | 'dead_letter';
  attempts: number;
  max_attempts: number;
  next_attempt_at: Date;
  locked_until: Date | null;
  last_error: string | null;
  delivered_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface DeliveryLogRow {
  id: string;
  event_id: string;
  endpoint_id: string;
  attempt_number: number;
  http_status: number | null;
  response_snippet: string | null;
  error_message: string | null;
  latency_ms: number;
  succeeded: boolean;
  created_at: Date;
}

/** Canonical JSON serialization so object key order matches PostgreSQL JSONB semantics. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const entries = keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${entries.join(',')}}`;
}

export function registerEventRoutes(app: FastifyInstance, redis: Redis): void {
  app.post('/events', async (request, reply) => {
    const body = validateSchema(createEventSchema, request.body);
    const maxAttempts = body.max_attempts ?? env.MAX_RETRY_ATTEMPTS;

    const result = await withTransaction(async (client) => {
      const endpointRes = await client.query<{ id: string; is_active: boolean }>(
        'SELECT id, is_active FROM endpoints WHERE id = $1',
        [body.endpoint_id],
      );
      const endpoint = endpointRes.rows[0];
      if (!endpoint) {
        throw new NotFoundError(`Endpoint ${body.endpoint_id} not found`);
      }
      if (!endpoint.is_active) {
        throw new ConflictError(`Endpoint ${body.endpoint_id} is inactive`);
      }

      const insertRes = await client.query<EventRow>(
        `INSERT INTO events (endpoint_id, idempotency_key, event_type, payload, max_attempts)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (endpoint_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [
          body.endpoint_id,
          body.idempotency_key,
          body.event_type,
          JSON.stringify(body.payload),
          maxAttempts,
        ],
      );

      if (insertRes.rows[0]) {
        return { event: insertRes.rows[0], deduplicated: false };
      }

      const existingRes = await client.query<EventRow>(
        `SELECT * FROM events WHERE endpoint_id = $1 AND idempotency_key = $2`,
        [body.endpoint_id, body.idempotency_key],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new Error('Idempotent event lookup failed unexpectedly');
      }

      if (
        existing.event_type !== body.event_type ||
        stableStringify(existing.payload) !== stableStringify(body.payload)
      ) {
        throw new ConflictError(
          `Idempotency key "${body.idempotency_key}" was already used with a different payload or event_type`,
        );
      }

      return { event: existing, deduplicated: true };
    });

    if (!result.deduplicated) {
      // Wake workers only after Postgres COMMIT succeeds so workers always see the row.
      await signalWorkerWakeup(redis).catch((err: unknown) => {
        request.log.warn({ err }, 'Failed to push Redis wakeup signal');
      });
    }

    return reply.status(result.deduplicated ? 200 : 202).send({
      event_id: result.event.id,
      endpoint_id: result.event.endpoint_id,
      status: result.event.status,
      deduplicated: result.deduplicated,
      created_at: result.event.created_at,
    });
  });

  app.get('/events', async (request, reply) => {
    const querySchema = z.object({
      status: z
        .enum(['pending', 'processing', 'retrying', 'delivered', 'dead_letter'])
        .optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    });
    const query = validateSchema(querySchema, request.query);

    const [eventsRes, countsRes] = await Promise.all([
      query.status
        ? pool.query<EventRow>(
            `SELECT * FROM events WHERE status = $1 ORDER BY created_at DESC LIMIT $2`,
            [query.status, query.limit],
          )
        : pool.query<EventRow>(
            `SELECT * FROM events ORDER BY created_at DESC LIMIT $1`,
            [query.limit],
          ),
      pool.query<{ status: EventRow['status']; count: number }>(
        `SELECT status, COUNT(*)::int AS count FROM events GROUP BY status`,
      ),
    ]);

    const summary = {
      pending: 0,
      processing: 0,
      retrying: 0,
      delivered: 0,
      dead_letter: 0,
    };
    for (const row of countsRes.rows) {
      summary[row.status] = row.count;
    }

    return reply.send({
      summary,
      events: eventsRes.rows,
    });
  });

  app.get('/events/:id', async (request, reply) => {
    const params = validateSchema(uuidParamsSchema, request.params);

    const eventRes = await pool.query<EventRow>(
      'SELECT * FROM events WHERE id = $1',
      [params.id],
    );
    const event = eventRes.rows[0];
    if (!event) {
      throw new NotFoundError(`Event ${params.id} not found`);
    }

    const logsRes = await pool.query<DeliveryLogRow>(
      `SELECT * FROM delivery_logs
       WHERE event_id = $1
       ORDER BY attempt_number ASC, created_at ASC`,
      [params.id],
    );

    return reply.send({
      ...event,
      delivery_logs: logsRes.rows,
    });
  });

  app.post('/events/:id/replay', async (request, reply) => {
    const params = validateSchema(uuidParamsSchema, request.params);

    const updated = await withTransaction(async (client) => {
      const existingRes = await client.query<EventRow>(
        'SELECT * FROM events WHERE id = $1 FOR UPDATE',
        [params.id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new NotFoundError(`Event ${params.id} not found`);
      }

      if (existing.status === 'processing') {
        throw new ConflictError(
          `Event ${params.id} is currently processing and cannot be replayed`,
        );
      }

      const updateRes = await client.query<EventRow>(
        `UPDATE events
         SET status = 'pending',
             attempts = 0,
             next_attempt_at = NOW(),
             locked_until = NULL,
             last_error = NULL,
             delivered_at = NULL
         WHERE id = $1
         RETURNING *`,
        [params.id],
      );

      return updateRes.rows[0]!;
    });

    await signalWorkerWakeup(redis).catch((err: unknown) => {
      request.log.warn({ err }, 'Failed to push Redis wakeup signal on replay');
    });

    return reply.status(202).send({
      event_id: updated.id,
      status: updated.status,
      attempts: updated.attempts,
      next_attempt_at: updated.next_attempt_at,
    });
  });
}
