import { type ChildProcess, spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, pool } from '../src/db/pool.js';
import { createRedisClient, WAKEUP_QUEUE_KEY } from '../src/redis/client.js';
import { verifyWebhookSignature } from '../src/security/hmac.js';
import { WorkerRunner } from '../src/worker/loop.js';

interface RecordedDelivery {
  eventId: string;
  eventType: string;
  attemptHeader: number;
  signatureHeader: string;
  rawBody: string;
  body: Record<string, unknown>;
}

interface MockBehavior {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
}

class MockWebhookReceiver {
  private server: http.Server | null = null;
  private port = 0;
  public deliveries: RecordedDelivery[] = [];
  public handler: (reqBody: Record<string, unknown>, req: http.IncomingMessage) => MockBehavior =
    () => ({ statusCode: 200, body: 'ok' });

  async start(fixedPort = 0): Promise<string> {
    if (this.server) return this.url;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        const eventId = String(req.headers['x-hermes-event-id'] ?? '');
        const eventType = String(req.headers['x-hermes-event-type'] ?? '');
        const attemptHeader = Number(req.headers['x-hermes-delivery-attempt'] ?? '0');
        const signatureHeader = String(req.headers['x-hermes-signature'] ?? '');

        this.deliveries.push({
          eventId,
          eventType,
          attemptHeader,
          signatureHeader,
          rawBody,
          body: parsed,
        });

        const outcome = this.handler(parsed, req);
        res.writeHead(outcome.statusCode, {
          'Content-Type': 'text/plain',
          ...(outcome.headers ?? {}),
        });
        res.end(outcome.body ?? '');
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(fixedPort, '127.0.0.1', () => resolve());
    });

    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.url;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/webhook`;
  }

  get boundPort(): number {
    return this.port;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

async function pollUntil(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function spawnWorkerProcess(extraEnv: Record<string, string> = {}): ChildProcess {
  return spawn(
    process.execPath,
    ['node_modules/tsx/dist/cli.mjs', 'src/worker/index.ts'],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        WORKER_CONCURRENCY: '5',
        DELIVERY_TIMEOUT_MS: '2000',
        LEASE_DURATION_SECONDS: '15',
        ALLOW_PRIVATE_NETWORK_TARGETS: 'true',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
}

async function stopWorkerProcesses(children: ChildProcess[]): Promise<void> {
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null) {
            resolve();
            return;
          }
          child.once('exit', () => resolve());
          child.kill('SIGTERM');
          setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
          }, 5000).unref();
        }),
    ),
  );
}

describe('Hermes Integration, Multi-Worker Concurrency & Chaos Suite', () => {
  const redis = createRedisClient();
  const { app } = buildServer({ logger: false, redis });

  beforeAll(async () => {
    await runMigrations();
    await app.ready();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE delivery_logs, events, endpoints CASCADE');
    const rlKeys = await redis.keys('hermes:rl:*');
    if (rlKeys.length > 0) {
      await redis.del(...rlKeys);
    }
    await redis.del(WAKEUP_QUEUE_KEY);
  });

  afterAll(async () => {
    await app.close();
    await redis.quit();
    await closePool();
  });

  it('enforces atomic idempotency per (endpoint_id, idempotency_key) under concurrent requests', async () => {
    const ep1Res = await app.inject({
      method: 'POST',
      url: '/endpoints',
      payload: { url: 'http://127.0.0.1:9999/hook1' },
    });
    expect(ep1Res.statusCode).toBe(201);
    const ep1 = ep1Res.json() as { id: string; secret: string };
    expect(ep1.secret).toMatch(/^whsec_/);

    // GET /endpoints/:id must never expose the secret.
    const ep1Get = await app.inject({ method: 'GET', url: `/endpoints/${ep1.id}` });
    expect(ep1Get.statusCode).toBe(200);
    expect(ep1Get.json()).not.toHaveProperty('secret');

    const epList = await app.inject({ method: 'GET', url: '/endpoints' });
    expect(epList.statusCode).toBe(200);
    expect(
      (epList.json() as { endpoints: Array<{ id: string }> }).endpoints.some(
        (e) => e.id === ep1.id,
      ),
    ).toBe(true);

    const ep2Res = await app.inject({
      method: 'POST',
      url: '/endpoints',
      payload: { url: 'http://127.0.0.1:9999/hook2' },
    });
    const ep2 = ep2Res.json() as { id: string };

    // Fire 10 concurrent identical submissions to ep1.
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        app.inject({
          method: 'POST',
          url: '/events',
          payload: {
            endpoint_id: ep1.id,
            idempotency_key: 'order-123',
            event_type: 'order.paid',
            payload: { orderId: 123, amount: 5000 },
          },
        }),
      ),
    );

    const statuses = responses.map((r) => r.statusCode);
    expect(statuses.filter((s) => s === 202)).toHaveLength(1);
    expect(statuses.filter((s) => s === 200)).toHaveLength(9);

    const eventIds = new Set(
      responses.map((r) => (r.json() as { event_id: string }).event_id),
    );
    expect(eventIds.size).toBe(1);

    // Same key on ep2 must create a separate event.
    const ep2EventRes = await app.inject({
      method: 'POST',
      url: '/events',
      payload: {
        endpoint_id: ep2.id,
        idempotency_key: 'order-123',
        event_type: 'order.paid',
        payload: { orderId: 123, amount: 5000 },
      },
    });
    expect(ep2EventRes.statusCode).toBe(202);
    expect((ep2EventRes.json() as { event_id: string }).event_id).not.toBe(
      [...eventIds][0],
    );

    // Reusing key with a different payload on ep1 must return 409 Conflict.
    const mismatchRes = await app.inject({
      method: 'POST',
      url: '/events',
      payload: {
        endpoint_id: ep1.id,
        idempotency_key: 'order-123',
        event_type: 'order.paid',
        payload: { orderId: 123, amount: 9999 },
      },
    });
    expect(mismatchRes.statusCode).toBe(409);
  });

  it('delivers via 3 parallel worker processes with zero duplicates, handles 429/500/400, verifies HMAC, and replays DLQ', async () => {
    const receiver = new MockWebhookReceiver();
    const targetUrl = await receiver.start();

    const attemptsByKey = new Map<string, number>();
    let allow400Replay = false;

    receiver.handler = (reqBody) => {
      const payload = reqBody.payload as { kind?: string; key?: string };
      const key = String(payload.key ?? '');
      const count = (attemptsByKey.get(key) ?? 0) + 1;
      attemptsByKey.set(key, count);

      if (payload.kind === 'ok') {
        return { statusCode: 200, body: 'accepted' };
      }
      if (payload.kind === 'rate_429') {
        return count === 1
          ? { statusCode: 429, headers: { 'Retry-After': '0' }, body: 'slow down' }
          : { statusCode: 200, body: 'recovered-429' };
      }
      if (payload.kind === 'flaky_500') {
        return count <= 2
          ? { statusCode: 500, body: 'internal error' }
          : { statusCode: 200, body: 'recovered-500' };
      }
      if (payload.kind === 'bad_400') {
        return allow400Replay
          ? { statusCode: 200, body: 'fixed-and-replayed' }
          : { statusCode: 400, body: 'bad schema' };
      }
      return { statusCode: 200, body: 'ok' };
    };

    const epRes = await app.inject({
      method: 'POST',
      url: '/endpoints',
      payload: {
        url: targetUrl,
        rate_limit_per_sec: 100,
        rate_limit_burst: 100,
      },
    });
    const endpoint = epRes.json() as { id: string; secret: string };

    // Enqueue 12 'ok' events + 1 '429' + 1 '500' + 1 '400'.
    const okIds: string[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/events',
        payload: {
          endpoint_id: endpoint.id,
          idempotency_key: `ok-${i}`,
          event_type: 'invoice.paid',
          payload: { kind: 'ok', key: `ok-${i}` },
        },
      });
      okIds.push((res.json() as { event_id: string }).event_id);
    }

    const res429 = await app.inject({
      method: 'POST',
      url: '/events',
      payload: {
        endpoint_id: endpoint.id,
        idempotency_key: 'evt-429',
        event_type: 'invoice.paid',
        payload: { kind: 'rate_429', key: 'evt-429' },
      },
    });
    const id429 = (res429.json() as { event_id: string }).event_id;

    const res500 = await app.inject({
      method: 'POST',
      url: '/events',
      payload: {
        endpoint_id: endpoint.id,
        idempotency_key: 'evt-500',
        event_type: 'invoice.paid',
        payload: { kind: 'flaky_500', key: 'evt-500' },
      },
    });
    const id500 = (res500.json() as { event_id: string }).event_id;

    const res400 = await app.inject({
      method: 'POST',
      url: '/events',
      payload: {
        endpoint_id: endpoint.id,
        idempotency_key: 'evt-400',
        event_type: 'invoice.paid',
        payload: { kind: 'bad_400', key: 'evt-400' },
      },
    });
    const id400 = (res400.json() as { event_id: string }).event_id;

    // Spin up 3 real OS worker processes in parallel.
    const workers = [
      spawnWorkerProcess(),
      spawnWorkerProcess(),
      spawnWorkerProcess(),
    ];

    try {
      await pollUntil(async () => {
        const { rows } = await pool.query<{ status: string; count: string }>(
          'SELECT status, COUNT(*)::text AS count FROM events GROUP BY status',
        );
        const counts = new Map(rows.map((r) => [r.status, Number(r.count)]));
        return (
          counts.get('delivered') === 14 && counts.get('dead_letter') === 1
        );
      }, 20_000);

      // Verify zero duplicate deliveries for all 12 'ok' events.
      for (const id of okIds) {
        const hits = receiver.deliveries.filter((d) => d.eventId === id);
        expect(hits).toHaveLength(1);
        expect(
          verifyWebhookSignature(endpoint.secret, hits[0]!.signatureHeader, hits[0]!.rawBody),
        ).toBe(true);
      }

      // Verify 429 and 500 events retried and succeeded with ordered delivery logs.
      const detail429 = (
        await app.inject({ method: 'GET', url: `/events/${id429}` })
      ).json() as { status: string; attempts: number; delivery_logs: Array<{ http_status: number }> };
      expect(detail429.status).toBe('delivered');
      expect(detail429.attempts).toBe(2);
      expect(detail429.delivery_logs.map((l) => l.http_status)).toEqual([429, 200]);

      const detail500 = (
        await app.inject({ method: 'GET', url: `/events/${id500}` })
      ).json() as { status: string; attempts: number; delivery_logs: Array<{ http_status: number }> };
      expect(detail500.status).toBe('delivered');
      expect(detail500.attempts).toBe(3);
      expect(detail500.delivery_logs.map((l) => l.http_status)).toEqual([500, 500, 200]);

      // Verify 400 immediately went to dead_letter on attempt 1.
      const detail400 = (
        await app.inject({ method: 'GET', url: `/events/${id400}` })
      ).json() as { status: string; attempts: number; delivery_logs: Array<{ http_status: number }> };
      expect(detail400.status).toBe('dead_letter');
      expect(detail400.attempts).toBe(1);

      // Fix receiver bug and replay the dead-lettered event (even with PowerShell default form header).
      allow400Replay = true;
      const replayRes = await app.inject({
        method: 'POST',
        url: `/events/${id400}/replay`,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      });
      expect(replayRes.statusCode).toBe(202);

      await pollUntil(async () => {
        const { rows } = await pool.query<{ status: string }>(
          'SELECT status FROM events WHERE id = $1',
          [id400],
        );
        return rows[0]?.status === 'delivered';
      });
    } finally {
      await stopWorkerProcesses(workers);
      await receiver.stop();
    }
  });

  it('survives a mid-run receiver crash & restart with zero lost events', async () => {
    const receiver = new MockWebhookReceiver();
    const targetUrl = await receiver.start();
    const savedPort = receiver.boundPort;

    const deliveredIds = new Set<string>();
    let crashed = false;

    receiver.handler = (reqBody) => {
      deliveredIds.add(String(reqBody.id));
      return { statusCode: 200, body: 'ok' };
    };

    const epRes = await app.inject({
      method: 'POST',
      url: '/endpoints',
      payload: {
        url: targetUrl,
        rate_limit_per_sec: 100,
        rate_limit_burst: 100,
      },
    });
    const endpoint = epRes.json() as { id: string };

    const worker = new WorkerRunner({
      concurrency: 5,
      baseBackoffMs: 100,
      maxBackoffMs: 500,
      timeoutMs: 1000,
      fallbackPollSeconds: 1,
      allowPrivateTargets: true,
    });
    worker.start();

    try {
      for (let i = 0; i < 30; i++) {
        await app.inject({
          method: 'POST',
          url: '/events',
          payload: {
            endpoint_id: endpoint.id,
            idempotency_key: `chaos-${i}`,
            event_type: 'chaos.ping',
            payload: { index: i },
          },
        });
      }

      // Wait until a few events arrive, then abruptly kill the receiver mid-run.
      await pollUntil(async () => deliveredIds.size >= 5);
      if (!crashed) {
        crashed = true;
        await receiver.stop();
        await new Promise((resolve) => setTimeout(resolve, 400));
        await receiver.start(savedPort);
      }

      await pollUntil(async () => {
        const { rows } = await pool.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM events WHERE status = 'delivered'",
        );
        return Number(rows[0]?.count) === 30;
      }, 20_000);

      expect(deliveredIds.size).toBe(30);
    } finally {
      await worker.stop();
      await receiver.stop();
    }
  });

  it('reclaims stale processing leases after a simulated worker SIGKILL crash', async () => {
    const receiver = new MockWebhookReceiver();
    const targetUrl = await receiver.start();

    const epRes = await app.inject({
      method: 'POST',
      url: '/endpoints',
      payload: { url: targetUrl, rate_limit_per_sec: 50, rate_limit_burst: 50 },
    });
    const endpoint = epRes.json() as { id: string };

    const evtRes = await app.inject({
      method: 'POST',
      url: '/events',
      payload: {
        endpoint_id: endpoint.id,
        idempotency_key: 'orphaned-lease-1',
        event_type: 'job.finished',
        payload: { ok: true },
      },
    });
    const eventId = (evtRes.json() as { event_id: string }).event_id;

    // Simulate a worker that claimed the row and crashed with SIGKILL before finishing.
    await pool.query(
      `UPDATE events
       SET status = 'processing',
           locked_until = NOW() - INTERVAL '2 seconds'
       WHERE id = $1`,
      [eventId],
    );

    const worker = new WorkerRunner({
      concurrency: 2,
      leaseSeconds: 5,
      fallbackPollSeconds: 1,
      allowPrivateTargets: true,
    });
    worker.start();

    try {
      await pollUntil(async () => {
        const { rows } = await pool.query<{ status: string }>(
          'SELECT status FROM events WHERE id = $1',
          [eventId],
        );
        return rows[0]?.status === 'delivered';
      });
      expect(receiver.deliveries).toHaveLength(1);
    } finally {
      await worker.stop();
      await receiver.stop();
    }
  });

  it('enforces per-endpoint Redis token bucket rate limits without burning retry attempts', async () => {
    const receiver = new MockWebhookReceiver();
    const targetUrl = await receiver.start();

    const epRes = await app.inject({
      method: 'POST',
      url: '/endpoints',
      payload: {
        url: targetUrl,
        rate_limit_per_sec: 5,
        rate_limit_burst: 5,
      },
    });
    const endpoint = epRes.json() as { id: string };

    for (let i = 0; i < 12; i++) {
      await app.inject({
        method: 'POST',
        url: '/events',
        payload: {
          endpoint_id: endpoint.id,
          idempotency_key: `rl-${i}`,
          event_type: 'rl.test',
          payload: { i },
        },
      });
    }

    const worker = new WorkerRunner({
      concurrency: 10,
      fallbackPollSeconds: 1,
      allowPrivateTargets: true,
    });

    const startedAt = Date.now();
    worker.start();

    try {
      await pollUntil(async () => {
        const { rows } = await pool.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM events WHERE status = 'delivered'",
        );
        return Number(rows[0]?.count) === 12;
      }, 15_000);

      const elapsedMs = Date.now() - startedAt;
      // Burst of 5 immediate + 7 tokens at 5/sec => should take > 1000ms.
      expect(elapsedMs).toBeGreaterThan(900);

      // Rate-limited reschedules must NOT increment delivery attempts above 1.
      const { rows } = await pool.query<{ max_attempts_used: number }>(
        'SELECT MAX(attempts)::int AS max_attempts_used FROM events',
      );
      expect(rows[0]?.max_attempts_used).toBe(1);
    } finally {
      await worker.stop();
      await receiver.stop();
    }
  });

  it('serves the web console UI, event list summary, and built-in demo receiver routes', async () => {
    const uiRes = await app.inject({ method: 'GET', url: '/' });
    expect(uiRes.statusCode).toBe(200);
    expect(uiRes.headers['content-type']).toContain('text/html');
    expect(uiRes.body).toContain('Hermes');

    const modeRes = await app.inject({
      method: 'POST',
      url: '/_demo/mode',
      payload: { mode: '400' },
    });
    expect(modeRes.statusCode).toBe(200);

    const hookRes = await app.inject({
      method: 'POST',
      url: '/_demo/receiver',
      headers: {
        'x-hermes-event-id': 'evt-demo',
        'x-hermes-event-type': 'order.paid',
        'x-hermes-delivery-attempt': '1',
        'x-hermes-signature': 't=1,v1=abc',
      },
      payload: { ok: true },
    });
    expect(hookRes.statusCode).toBe(400);

    const stateRes = await app.inject({ method: 'GET', url: '/_demo/state' });
    expect(stateRes.statusCode).toBe(200);
    const state = stateRes.json() as { mode: string; received: Array<{ event_id: string }> };
    expect(state.mode).toBe('400');
    expect(state.received[0]?.event_id).toBe('evt-demo');

    const eventsRes = await app.inject({ method: 'GET', url: '/events' });
    expect(eventsRes.statusCode).toBe(200);
    expect(eventsRes.json()).toHaveProperty('summary');
  });
});
