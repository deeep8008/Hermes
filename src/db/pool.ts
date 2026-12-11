import { Pool, type PoolClient } from 'pg';
import { env } from '../config/env.js';

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.PG_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

/**
 * Execute work inside a PostgreSQL transaction, committing on success
 * and rolling back cleanly on any thrown error.
 */
export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original failure when rollback also fails (e.g., dropped socket).
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Gracefully drain and close the shared PostgreSQL connection pool. */
export async function closePool(): Promise<void> {
  await pool.end();
}
