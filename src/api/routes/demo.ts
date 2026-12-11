import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { validateSchema } from '../schemas.js';

type DemoMode = '200' | '429' | '500' | '400' | 'flaky';

interface DemoDeliveryEntry {
  received_at: string;
  event_id: string;
  event_type: string;
  attempt: number;
  signature: string;
  responded_status: number;
  payload: unknown;
}

const MAX_DEMO_HISTORY = 25;

export function registerDemoRoutes(app: FastifyInstance): void {
  let mode: DemoMode = '200';
  let hitCount = 0;
  const history: DemoDeliveryEntry[] = [];

  const receiverUrl =
    env.DEMO_RECEIVER_URL ?? `http://127.0.0.1:${env.PORT}/_demo/receiver`;

  app.get('/_demo/state', { logLevel: 'silent' }, async (_request, reply) => {
    return reply.send({
      mode,
      receiver_url: receiverUrl,
      received: history,
    });
  });

  app.post('/_demo/mode', async (request, reply) => {
    const body = validateSchema(
      z.object({
        mode: z.enum(['200', '429', '500', '400', 'flaky']),
      }),
      request.body,
    );
    mode = body.mode;
    return reply.send({ mode, receiver_url: receiverUrl });
  });

  app.post('/_demo/clear', async (_request, reply) => {
    history.length = 0;
    hitCount = 0;
    return reply.send({ cleared: true });
  });

  app.post('/_demo/receiver', async (request, reply) => {
    hitCount++;

    let statusCode = 200;
    let body = 'ok';
    const headers: Record<string, string> = {};

    if (mode === '400') {
      statusCode = 400;
      body = 'bad request payload';
    } else if (mode === '429') {
      statusCode = 429;
      headers['Retry-After'] = '2';
      body = 'rate limited by downstream receiver';
    } else if (mode === '500') {
      statusCode = 500;
      body = 'downstream internal error';
    } else if (mode === 'flaky') {
      if (hitCount % 2 === 1) {
        statusCode = 500;
        body = 'transient flaky 500';
      }
    }

    const parsedBody =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
        : request.body;

    history.unshift({
      received_at: new Date().toISOString(),
      event_id: String(request.headers['x-hermes-event-id'] ?? ''),
      event_type: String(request.headers['x-hermes-event-type'] ?? ''),
      attempt: Number(request.headers['x-hermes-delivery-attempt'] ?? '0'),
      signature: String(request.headers['x-hermes-signature'] ?? ''),
      responded_status: statusCode,
      payload: parsedBody,
    });

    if (history.length > MAX_DEMO_HISTORY) {
      history.length = MAX_DEMO_HISTORY;
    }

    for (const [k, v] of Object.entries(headers)) {
      reply.header(k, v);
    }

    return reply.status(statusCode).send(body);
  });
}
