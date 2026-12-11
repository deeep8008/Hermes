import Fastify, { type FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { pool } from '../db/pool.js';
import { createRedisClient } from '../redis/client.js';
import { AppError } from './errors.js';
import { registerDemoRoutes } from './routes/demo.js';
import { registerEndpointRoutes } from './routes/endpoints.js';
import { registerEventRoutes } from './routes/events.js';
import { registerUiRoute } from './ui.js';

export interface ServerOptions {
  logger?: boolean;
  redis?: Redis;
}

export function buildServer(options: ServerOptions = {}): {
  app: FastifyInstance;
  redis: Redis;
} {
  const ownsRedis = options.redis === undefined;
  const redis = options.redis ?? createRedisClient();

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1024 * 1024, // 1 MiB max webhook event payload
  });

  // Accept empty or form-encoded POST bodies cleanly (e.g., PowerShell Invoke-RestMethod on /replay).
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_req, body, done) => {
      const trimmed = typeof body === 'string' ? body.trim() : '';
      if (!trimmed) {
        done(null, undefined);
        return;
      }
      done(null, Object.fromEntries(new URLSearchParams(trimmed)));
    },
  );

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
    }

    if (
      typeof error === 'object' &&
      error !== null &&
      'statusCode' in error &&
      typeof (error as { statusCode: unknown }).statusCode === 'number'
    ) {
      const statusCode = (error as { statusCode: number }).statusCode;
      if (statusCode >= 400 && statusCode < 500) {
        return reply.status(statusCode).send({
          error: 'BAD_REQUEST',
          message: error instanceof Error ? error.message : 'Bad request',
        });
      }
    }

    request.log.error({ err: error }, 'Unhandled API error');
    return reply.status(500).send({
      error: 'INTERNAL_SERVER_ERROR',
      message: 'An unexpected error occurred',
    });
  });

  app.get('/health', { logLevel: 'silent' }, async (_request, reply) => {
    await pool.query('SELECT 1');
    const pong = await redis.ping();
    return reply.send({
      status: 'ok',
      postgres: 'ok',
      redis: pong === 'PONG' ? 'ok' : pong,
    });
  });

  registerUiRoute(app);
  registerDemoRoutes(app);
  registerEndpointRoutes(app);
  registerEventRoutes(app, redis);

  app.addHook('onClose', async () => {
    if (ownsRedis) {
      await redis.quit();
    }
  });

  return { app, redis };
}
