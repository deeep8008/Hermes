import type { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { createRedisClient, waitForWakeup } from '../redis/client.js';
import { claimDueEvents } from './claim.js';
import { type DeliveryOptions, deliverEvent } from './deliver.js';

export interface WorkerRunnerOptions extends DeliveryOptions {
  concurrency?: number;
  leaseSeconds?: number;
  fallbackPollSeconds?: number;
  redisUrl?: string;
}

/**
 * Concurrent webhook delivery worker loop.
 * Uses bounded in-flight promises, Postgres `FOR UPDATE SKIP LOCKED`,
 * Redis BRPOP wake-up hints with a short fallback poll, and graceful drain on stop.
 */
export class WorkerRunner {
  private readonly concurrency: number;
  private readonly leaseSeconds: number;
  private readonly fallbackPollSeconds: number;
  private readonly deliveryOptions: DeliveryOptions;
  private readonly redis: Redis;
  private readonly blockingRedis: Redis;
  private readonly inFlight = new Set<Promise<void>>();

  private stopping = false;
  private loopPromise: Promise<void> | null = null;

  constructor(options: WorkerRunnerOptions = {}) {
    this.concurrency = options.concurrency ?? env.WORKER_CONCURRENCY;
    this.leaseSeconds = options.leaseSeconds ?? env.LEASE_DURATION_SECONDS;
    this.fallbackPollSeconds = options.fallbackPollSeconds ?? 1;
    this.deliveryOptions = {
      timeoutMs: options.timeoutMs,
      baseBackoffMs: options.baseBackoffMs,
      maxBackoffMs: options.maxBackoffMs,
      allowPrivateTargets: options.allowPrivateTargets,
    };

    const redisUrl = options.redisUrl ?? env.REDIS_URL;
    this.redis = createRedisClient(redisUrl);
    this.blockingRedis = createRedisClient(redisUrl);
  }

  /** Start the worker polling loop in the background. */
  start(): void {
    if (this.loopPromise) return;
    this.stopping = false;
    this.loopPromise = this.runLoop();
  }

  /** Gracefully stop claiming new work and wait for all in-flight HTTP deliveries to settle. */
  async stop(): Promise<void> {
    if (this.stopping) {
      await this.loopPromise;
      return;
    }

    this.stopping = true;
    // Interrupt any active BRPOP immediately without waiting for timeout.
    this.blockingRedis.disconnect();

    if (this.loopPromise) {
      await this.loopPromise;
      this.loopPromise = null;
    }

    if (this.inFlight.size > 0) {
      await Promise.allSettled(this.inFlight);
    }

    await this.redis.quit().catch(() => undefined);
  }

  get activeCount(): number {
    return this.inFlight.size;
  }

  private async runLoop(): Promise<void> {
    while (!this.stopping) {
      try {
        const availableSlots = this.concurrency - this.inFlight.size;
        if (availableSlots <= 0) {
          await Promise.race(this.inFlight);
          continue;
        }

        const claimed = await claimDueEvents(availableSlots, this.leaseSeconds);

        if (claimed.length === 0) {
          if (this.stopping) break;
          try {
            await waitForWakeup(this.blockingRedis, this.fallbackPollSeconds);
          } catch {
            if (this.stopping) break;
            await new Promise((resolve) => setTimeout(resolve, 250));
          }
          continue;
        }

        for (const event of claimed) {
          const task: Promise<void> = deliverEvent(
            event,
            this.redis,
            this.deliveryOptions,
          )
            .then(() => undefined)
            .catch((err: unknown) => {
              console.error(
                `[worker] unexpected error delivering event ${event.id}:`,
                err,
              );
            })
            .finally(() => {
              this.inFlight.delete(task);
            });

          this.inFlight.add(task);
        }
      } catch (err) {
        if (this.stopping) break;
        console.error('[worker] loop error:', err);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }
}
