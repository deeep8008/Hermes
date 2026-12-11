import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { buildServer } from '../src/api/server.js';
import { runMigrations } from '../src/db/migrate.js';
import { closePool, pool } from '../src/db/pool.js';
import { createRedisClient, WAKEUP_QUEUE_KEY } from '../src/redis/client.js';
import { WorkerRunner } from '../src/worker/loop.js';

const TOTAL_EVENTS = 1200;
const INGEST_CONCURRENCY = 50;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx] ?? 0;
}

async function main(): Promise<void> {
  await runMigrations();

  const redis = createRedisClient();
  await pool.query('TRUNCATE delivery_logs, events, endpoints CASCADE');
  const rlKeys = await redis.keys('hermes:rl:*');
  if (rlKeys.length > 0) await redis.del(...rlKeys);
  await redis.del(WAKEUP_QUEUE_KEY);

  // Local flaky mock receiver: 5% transient 500s + small realistic jitter (1-5ms).
  let receiverHits = 0;
  const uniqueDeliveredIds = new Set<string>();
  let totalDelivered200s = 0;

  const mockReceiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      receiverHits++;
      const eventId = String(req.headers['x-hermes-event-id'] ?? '');
      const jitterMs = 1 + (receiverHits % 5);

      setTimeout(() => {
        if (receiverHits % 20 === 0) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('simulated transient failure');
          return;
        }
        uniqueDeliveredIds.add(eventId);
        totalDelivered200s++;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      }, jitterMs);
    });
  });

  await new Promise<void>((resolve) => {
    mockReceiver.listen(0, '127.0.0.1', () => resolve());
  });
  const receiverPort = (mockReceiver.address() as AddressInfo).port;
  const targetUrl = `http://127.0.0.1:${receiverPort}/webhook`;

  const { app } = buildServer({ logger: false, redis });
  const apiUrl = await app.listen({ port: 0, host: '127.0.0.1' });

  const workers = [
    new WorkerRunner({
      concurrency: 20,
      baseBackoffMs: 50,
      maxBackoffMs: 500,
      timeoutMs: 3000,
      fallbackPollSeconds: 1,
      allowPrivateTargets: true,
    }),
    new WorkerRunner({
      concurrency: 20,
      baseBackoffMs: 50,
      maxBackoffMs: 500,
      timeoutMs: 3000,
      fallbackPollSeconds: 1,
      allowPrivateTargets: true,
    }),
    new WorkerRunner({
      concurrency: 20,
      baseBackoffMs: 50,
      maxBackoffMs: 500,
      timeoutMs: 3000,
      fallbackPollSeconds: 1,
      allowPrivateTargets: true,
    }),
  ];

  try {
    const epRes = await fetch(`${apiUrl}/endpoints`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: targetUrl,
        rate_limit_per_sec: 5000,
        rate_limit_burst: 5000,
      }),
    });
    const endpoint = (await epRes.json()) as { id: string };

    workers.forEach((w) => w.start());

    const benchStart = performance.now();
    let nextIndex = 0;

    // Concurrent ingestion load generator
    const ingestStart = performance.now();
    await Promise.all(
      Array.from({ length: INGEST_CONCURRENCY }, async () => {
        while (true) {
          const i = nextIndex++;
          if (i >= TOTAL_EVENTS) break;
          const res = await fetch(`${apiUrl}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              endpoint_id: endpoint.id,
              idempotency_key: `bench-${i}`,
              event_type: 'benchmark.event',
              payload: { index: i, ts: Date.now() },
            }),
          });
          if (res.status !== 202) {
            throw new Error(`Unexpected ingest status ${res.status}`);
          }
        }
      }),
    );
    const ingestElapsedMs = performance.now() - ingestStart;

    // Wait for all 1,200 events to reach 'delivered'
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const { rows } = await pool.query<{ count: string }>(
        "SELECT COUNT(*)::text AS count FROM events WHERE status = 'delivered'",
      );
      if (Number(rows[0]?.count) === TOTAL_EVENTS) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const totalElapsedMs = performance.now() - benchStart;

    const { rows: latencyRows } = await pool.query<{
      e2e_ms: number;
      http_ms: number;
    }>(
      `SELECT
         ROUND(EXTRACT(EPOCH FROM (e.delivered_at - e.created_at)) * 1000)::int AS e2e_ms,
         dl.latency_ms AS http_ms
       FROM events e
       JOIN delivery_logs dl
         ON dl.event_id = e.id AND dl.succeeded = TRUE
       ORDER BY e2e_ms ASC`,
    );

    const e2eSorted = latencyRows.map((r) => r.e2e_ms).sort((a, b) => a - b);
    const httpSorted = latencyRows.map((r) => r.http_ms).sort((a, b) => a - b);

    const summary = {
      total_events: TOTAL_EVENTS,
      delivered_events: uniqueDeliveredIds.size,
      duplicate_200_deliveries: totalDelivered200s - uniqueDeliveredIds.size,
      total_http_attempts: receiverHits,
      ingest_elapsed_ms: Math.round(ingestElapsedMs),
      ingest_throughput_eps: Math.round((TOTAL_EVENTS / ingestElapsedMs) * 1000),
      total_e2e_elapsed_ms: Math.round(totalElapsedMs),
      e2e_throughput_eps: Math.round((TOTAL_EVENTS / totalElapsedMs) * 1000),
      e2e_latency_ms: {
        p50: percentile(e2eSorted, 50),
        p95: percentile(e2eSorted, 95),
        p99: percentile(e2eSorted, 99),
      },
      http_delivery_latency_ms: {
        p50: percentile(httpSorted, 50),
        p95: percentile(httpSorted, 95),
        p99: percentile(httpSorted, 99),
      },
    };

    console.log('\n=== Hermes Benchmark Summary ===');
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await Promise.all(workers.map((w) => w.stop()));
    await app.close();
    await new Promise<void>((resolve) => mockReceiver.close(() => resolve()));
    await redis.quit();
    await closePool();
  }
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
