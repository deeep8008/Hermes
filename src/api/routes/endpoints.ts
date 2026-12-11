import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { assertSafeWebhookUrl } from '../../security/ssrf.js';
import { BadRequestError, NotFoundError } from '../errors.js';
import {
  createEndpointSchema,
  uuidParamsSchema,
  validateSchema,
} from '../schemas.js';

interface EndpointRow {
  id: string;
  url: string;
  secret: string;
  rate_limit_per_sec: number;
  rate_limit_burst: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
}

export function registerEndpointRoutes(app: FastifyInstance): void {
  app.post('/endpoints', async (request, reply) => {
    const body = validateSchema(createEndpointSchema, request.body);

    try {
      await assertSafeWebhookUrl(body.url, env.ALLOW_PRIVATE_NETWORK_TARGETS);
    } catch (err) {
      throw new BadRequestError(
        err instanceof Error ? err.message : 'Invalid target URL',
      );
    }

    const secret = `whsec_${crypto.randomBytes(32).toString('hex')}`;

    const { rows } = await pool.query<EndpointRow>(
      `INSERT INTO endpoints (url, secret, rate_limit_per_sec, rate_limit_burst)
       VALUES ($1, $2, $3, $4)
       RETURNING id, url, secret, rate_limit_per_sec, rate_limit_burst, is_active, created_at, updated_at`,
      [body.url, secret, body.rate_limit_per_sec, body.rate_limit_burst],
    );

    const endpoint = rows[0];
    if (!endpoint) {
      throw new Error('Failed to create endpoint');
    }

    return reply.status(201).send(endpoint);
  });

  app.get('/endpoints', async (_request, reply) => {
    const { rows } = await pool.query<Omit<EndpointRow, 'secret'>>(
      `SELECT id, url, rate_limit_per_sec, rate_limit_burst, is_active, created_at, updated_at
       FROM endpoints
       ORDER BY created_at DESC
       LIMIT 50`,
    );
    return reply.send({ endpoints: rows });
  });

  app.get('/endpoints/:id', async (request, reply) => {
    const params = validateSchema(uuidParamsSchema, request.params);

    const { rows } = await pool.query<Omit<EndpointRow, 'secret'>>(
      `SELECT id, url, rate_limit_per_sec, rate_limit_burst, is_active, created_at, updated_at
       FROM endpoints
       WHERE id = $1`,
      [params.id],
    );

    const endpoint = rows[0];
    if (!endpoint) {
      throw new NotFoundError(`Endpoint ${params.id} not found`);
    }

    return reply.send(endpoint);
  });
}
