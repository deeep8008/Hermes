import { env } from '../config/env.js';
import { closePool } from '../db/pool.js';
import { buildServer } from './server.js';

const { app } = buildServer({ logger: env.NODE_ENV !== 'test' });

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, 'Shutting down Hermes API');
  try {
    await app.close();
    await closePool();
    process.exit(0);
  } catch (err) {
    app.log.error({ err }, 'Error during API shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port: env.PORT, host: '0.0.0.0' });
} catch (err) {
  app.log.error({ err }, 'Failed to start Hermes API');
  await closePool();
  process.exit(1);
}
