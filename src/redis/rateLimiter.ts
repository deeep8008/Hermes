import type { Redis } from 'ioredis';

/**
 * Atomic Redis Lua token-bucket rate limiter.
 * KEYS[1] = bucket key (`hermes:rl:<endpoint_id>`)
 * ARGV[1] = refill rate (tokens per second)
 * ARGV[2] = max burst capacity
 * ARGV[3] = current unix timestamp in milliseconds
 * Returns [allowed (1|0), retryAfterMs].
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local rate = tonumber(ARGV[1])
local burst = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])

local data = redis.call('HMGET', key, 'tokens', 'last_ms')
local tokens = tonumber(data[1])
local last_ms = tonumber(data[2])

if tokens == nil or last_ms == nil then
  tokens = burst
  last_ms = now_ms
else
  local elapsed_ms = math.max(0, now_ms - last_ms)
  local refill = (elapsed_ms / 1000.0) * rate
  tokens = math.min(burst, tokens + refill)
  last_ms = now_ms
end

local ttl_sec = math.max(10, math.ceil(burst / rate) * 2 + 10)

if tokens >= 1.0 then
  tokens = tokens - 1.0
  redis.call('HSET', key, 'tokens', tostring(tokens), 'last_ms', tostring(last_ms))
  redis.call('EXPIRE', key, ttl_sec)
  return { 1, 0 }
else
  local deficit = 1.0 - tokens
  local retry_after_ms = math.ceil((deficit / rate) * 1000.0)
  redis.call('HSET', key, 'tokens', tostring(tokens), 'last_ms', tostring(last_ms))
  redis.call('EXPIRE', key, ttl_sec)
  return { 0, retry_after_ms }
end
`;

export interface RateLimitResult {
  allowed: boolean;
  retryAfterMs: number;
}

/** Attempt to consume one delivery token for `endpointId` atomically in Redis. */
export async function consumeEndpointToken(
  redis: Redis,
  endpointId: string,
  ratePerSec: number,
  burst: number,
  nowMs: number = Date.now(),
): Promise<RateLimitResult> {
  const key = `hermes:rl:${endpointId}`;
  const raw = (await redis.eval(
    TOKEN_BUCKET_LUA,
    1,
    key,
    String(ratePerSec),
    String(burst),
    String(nowMs),
  )) as [number, number];

  return {
    allowed: Number(raw[0]) === 1,
    retryAfterMs: Math.max(0, Number(raw[1]) || 0),
  };
}
