import { Redis } from 'ioredis';
import { env } from '../config/env.js';

export const WAKEUP_QUEUE_KEY = 'hermes:wakeup';
const MAX_WAKEUP_QUEUE_LEN = 1000;

/** Create a dedicated Redis client (use separate instances for blocking commands like BRPOP). */
export function createRedisClient(url: string = env.REDIS_URL): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}

/**
 * Push a bounded wake-up hint so idle workers check Postgres immediately instead
 * of waiting for the fallback poll interval.
 */
export async function signalWorkerWakeup(redis: Redis): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.lpush(WAKEUP_QUEUE_KEY, '1');
  pipeline.ltrim(WAKEUP_QUEUE_KEY, 0, MAX_WAKEUP_QUEUE_LEN - 1);
  await pipeline.exec();
}

/**
 * Block until a wake-up hint arrives or `timeoutSeconds` elapses.
 * Returns true if woken up by a signal, false on timeout.
 */
export async function waitForWakeup(
  blockingRedis: Redis,
  timeoutSeconds: number,
): Promise<boolean> {
  const result = await blockingRedis.brpop(WAKEUP_QUEUE_KEY, timeoutSeconds);
  return result !== null;
}
