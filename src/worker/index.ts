import { env } from '../config/env.js';
import { closePool } from '../db/pool.js';
import { WorkerRunner } from './loop.js';

const worker = new WorkerRunner({
  concurrency: env.WORKER_CONCURRENCY,
  leaseSeconds: env.LEASE_DURATION_SECONDS,
  timeoutMs: env.DELIVERY_TIMEOUT_MS,
  allowPrivateTargets: env.ALLOW_PRIVATE_NETWORK_TARGETS,
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(
    `[worker] received ${signal}, draining ${worker.activeCount} in-flight deliveries...`,
  );
  try {
    await worker.stop();
    await closePool();
    console.log('[worker] shutdown complete');
    process.exit(0);
  } catch (err) {
    console.error('[worker] shutdown error:', err);
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

console.log(
  `[worker] started (pid=${process.pid}, concurrency=${env.WORKER_CONCURRENCY}, lease=${env.LEASE_DURATION_SECONDS}s)`,
);
worker.start();
