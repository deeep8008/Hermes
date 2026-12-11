import 'dotenv/config';
import { z } from 'zod';

const booleanStringSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url().startsWith('postgres'),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),
  REDIS_URL: z.string().url().startsWith('redis'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(500).default(10),
  DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(100).max(60000).default(5000),
  MAX_RETRY_ATTEMPTS: z.coerce.number().int().min(1).max(25).default(5),
  LEASE_DURATION_SECONDS: z.coerce.number().int().min(5).max(600).default(30),
  ALLOW_PRIVATE_NETWORK_TARGETS: booleanStringSchema,
  DEMO_RECEIVER_URL: z.string().url().optional(),
});

export type Env = z.infer<typeof envSchema>;

/** Parse and validate environment variables, throwing a clear error on invalid config. */
export function parseEnv(rawEnv: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const formatted = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${formatted}`);
  }
  return result.data;
}

export const env: Env = parseEnv();
