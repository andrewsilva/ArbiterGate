import type { RateLimitCheckInput, RateLimitResult, RateLimiterPort } from '@arbitergate/core';
import { Redis } from 'ioredis';

export interface ValkeyEvalClient {
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  quit?(): Promise<unknown>;
}

/**
 * Atomic fixed-window counter in Valkey 8:
 * KEYS[1] = rate limit key
 * ARGV[1] = limit
 * ARGV[2] = windowMs
 * Returns: { allowed (0|1), currentCount, ttlMs }
 */
export const VALKEY_RATE_LIMIT_LUA = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])

local current = redis.call('INCR', key)
if current == 1 then
  redis.call('PEXPIRE', key, windowMs)
end

local pttl = redis.call('PTTL', key)
if pttl < 0 then
  redis.call('PEXPIRE', key, windowMs)
  pttl = windowMs
end

if current > limit then
  return {0, current, pttl}
end
return {1, current, pttl}
`;

export function createValkeyClient(valkeyUrl: string): Redis {
  return new Redis(valkeyUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    lazyConnect: true,
  });
}

export class ValkeyRateLimiter implements RateLimiterPort {
  private readonly client: ValkeyEvalClient;
  private readonly keyPrefix: string;

  constructor(client: ValkeyEvalClient, options: { keyPrefix?: string } = {}) {
    this.client = client;
    this.keyPrefix = options.keyPrefix ?? 'arbitergate:rl:';
  }

  async checkAndConsume(input: RateLimitCheckInput): Promise<RateLimitResult> {
    const key = `${this.keyPrefix}${input.key}`;
    const raw = (await this.client.eval(
      VALKEY_RATE_LIMIT_LUA,
      1,
      key,
      input.limit,
      input.windowMs
    )) as [number, number, number];

    const allowed = raw[0] === 1;
    const count = Number(raw[1] ?? 0);
    const ttlMs = Math.max(1, Number(raw[2] ?? input.windowMs));
    const resetAtMs = Date.now() + ttlMs;

    return {
      allowed,
      remaining: allowed ? Math.max(0, input.limit - count) : 0,
      resetAtMs,
      ...(!allowed ? { retryAfterMs: ttlMs } : {}),
    };
  }
}
