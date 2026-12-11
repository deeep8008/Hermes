import { z } from 'zod';
import { BadRequestError, formatZodError } from './errors.js';

export const createEndpointSchema = z.object({
  url: z
    .string()
    .url()
    .refine(
      (val) => val.startsWith('http://') || val.startsWith('https://'),
      'URL must use http:// or https://',
    ),
  rate_limit_per_sec: z.number().int().min(1).max(10_000).default(10),
  rate_limit_burst: z.number().int().min(1).max(50_000).default(20),
});

export const createEventSchema = z.object({
  endpoint_id: z.string().uuid(),
  idempotency_key: z.string().trim().min(1).max(255),
  event_type: z.string().trim().min(1).max(255),
  payload: z.record(z.unknown()),
  max_attempts: z.number().int().min(1).max(25).optional(),
});

export const uuidParamsSchema = z.object({
  id: z.string().uuid(),
});

export function validateSchema<T extends z.ZodTypeAny>(
  schema: T,
  input: unknown,
): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new BadRequestError('Validation failed', formatZodError(parsed.error));
  }
  return parsed.data;
}
