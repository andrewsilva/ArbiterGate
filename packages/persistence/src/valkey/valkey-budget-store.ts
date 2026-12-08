import type {
  BudgetReservationInput,
  BudgetReservationResult,
  BudgetStorePort,
  ProjectBudgetState,
} from '@arbitergate/core';
import type { ValkeyEvalClient } from './valkey-rate-limiter.js';

/**
 * Atomic Lua script for pre-flight budget reservation in Valkey 8 (Threat Model T-04).
 * Uses integer micro-USD (1 USD = 1_000_000 micro-USD) to avoid floating-point drift.
 *
 * KEYS[1] = budget hash key ("arbitergate:budget:<projectId>") -> fields: limit_micros, spent_micros, reserved_micros
 * KEYS[2] = reservations hash ("arbitergate:budget:<projectId>:res") -> reservationId -> amount_micros
 * KEYS[3] = reservations expiry zset ("arbitergate:budget:<projectId>:exp") -> reservationId -> expiresAtMs
 *
 * ARGV[1] = reservationId
 * ARGV[2] = estimatedMicros
 * ARGV[3] = nowMs
 * ARGV[4] = expiresAtMs
 *
 * Returns: { status (1=allowed, 0=exceeded, -1=unconfigured), limitMicros, spentMicros, reservedMicros }
 */
export const VALKEY_RESERVE_BUDGET_LUA = `
local budgetKey = KEYS[1]
local resHash = KEYS[2]
local expZset = KEYS[3]

local resId = ARGV[1]
local estMicros = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])
local expiresAtMs = tonumber(ARGV[4])

local limitStr = redis.call('HGET', budgetKey, 'limit_micros')
if not limitStr then
  return {-1, 0, 0, 0}
end

-- Prune expired reservations atomically
local expired = redis.call('ZRANGEBYSCORE', expZset, '-inf', nowMs)
local reclaimed = 0
for _, expId in ipairs(expired) do
  local amt = tonumber(redis.call('HGET', resHash, expId) or '0')
  reclaimed = reclaimed + amt
  redis.call('HDEL', resHash, expId)
  redis.call('ZREM', expZset, expId)
end

local limitMicros = tonumber(limitStr)
local spentMicros = tonumber(redis.call('HGET', budgetKey, 'spent_micros') or '0')
local reservedMicros = tonumber(redis.call('HGET', budgetKey, 'reserved_micros') or '0')
if reclaimed > 0 then
  reservedMicros = math.max(0, reservedMicros - reclaimed)
  redis.call('HSET', budgetKey, 'reserved_micros', reservedMicros)
end

if (spentMicros + reservedMicros + estMicros) > limitMicros then
  return {0, limitMicros, spentMicros, reservedMicros}
end

reservedMicros = reservedMicros + estMicros
redis.call('HSET', budgetKey, 'reserved_micros', reservedMicros)
redis.call('HSET', resHash, resId, estMicros)
redis.call('ZADD', expZset, expiresAtMs, resId)

return {1, limitMicros, spentMicros, reservedMicros}
`;

export const VALKEY_SETTLE_BUDGET_LUA = `
local budgetKey = KEYS[1]
local resHash = KEYS[2]
local expZset = KEYS[3]

local resId = ARGV[1]
local actualMicros = tonumber(ARGV[2])

local reservedAmt = tonumber(redis.call('HGET', resHash, resId) or '0')
redis.call('HDEL', resHash, resId)
redis.call('ZREM', expZset, resId)

local currentReserved = tonumber(redis.call('HGET', budgetKey, 'reserved_micros') or '0')
local currentSpent = tonumber(redis.call('HGET', budgetKey, 'spent_micros') or '0')
local newReserved = math.max(0, currentReserved - reservedAmt)
local newSpent = currentSpent + actualMicros

redis.call('HSET', budgetKey, 'reserved_micros', newReserved, 'spent_micros', newSpent)
return {newSpent, newReserved}
`;

export const VALKEY_RELEASE_BUDGET_LUA = `
local budgetKey = KEYS[1]
local resHash = KEYS[2]
local expZset = KEYS[3]

local resId = ARGV[1]

local reservedAmt = tonumber(redis.call('HGET', resHash, resId) or '0')
redis.call('HDEL', resHash, resId)
redis.call('ZREM', expZset, resId)

if reservedAmt > 0 then
  local currentReserved = tonumber(redis.call('HGET', budgetKey, 'reserved_micros') or '0')
  local newReserved = math.max(0, currentReserved - reservedAmt)
  redis.call('HSET', budgetKey, 'reserved_micros', newReserved)
  return newReserved
end
return tonumber(redis.call('HGET', budgetKey, 'reserved_micros') or '0')
`;

export const VALKEY_GET_BUDGET_LUA = `
local budgetKey = KEYS[1]
local limitStr = redis.call('HGET', budgetKey, 'limit_micros')
if not limitStr then
  return nil
end
local spentStr = redis.call('HGET', budgetKey, 'spent_micros') or '0'
local reservedStr = redis.call('HGET', budgetKey, 'reserved_micros') or '0'
return {tonumber(limitStr), tonumber(spentStr), tonumber(reservedStr)}
`;

const MICRO_SCALE = 1_000_000;

function usdToMicros(usd: number): number {
  return Math.max(0, Math.round(usd * MICRO_SCALE));
}

function microsToUsd(micros: number): number {
  return Math.round((micros / MICRO_SCALE) * 1e9) / 1e9;
}

export class ValkeyBudgetStore implements BudgetStorePort {
  private readonly client: ValkeyEvalClient;
  private readonly keyPrefix: string;
  private readonly nowMs: () => number;

  constructor(
    client: ValkeyEvalClient,
    options: { keyPrefix?: string; nowMs?: () => number } = {}
  ) {
    this.client = client;
    this.keyPrefix = options.keyPrefix ?? 'arbitergate:budget:';
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private keys(projectId: string): [string, string, string] {
    const base = `${this.keyPrefix}${projectId}`;
    return [base, `${base}:res`, `${base}:exp`];
  }

  async configureProject(projectId: string, limitUsd: number, spentUsd = 0): Promise<void> {
    const [budgetKey] = this.keys(projectId);
    const script = `
      redis.call('HSET', KEYS[1], 'limit_micros', ARGV[1], 'spent_micros', ARGV[2], 'reserved_micros', '0')
      return 1
    `;
    await this.client.eval(script, 1, budgetKey, usdToMicros(limitUsd), usdToMicros(spentUsd));
  }

  async reserve(input: BudgetReservationInput): Promise<BudgetReservationResult> {
    const [budgetKey, resHash, expZset] = this.keys(input.projectId);
    const now = this.nowMs();
    const expiresAt = now + (input.ttlMs ?? 120_000);
    const raw = (await this.client.eval(
      VALKEY_RESERVE_BUDGET_LUA,
      3,
      budgetKey,
      resHash,
      expZset,
      input.reservationId,
      usdToMicros(input.estimatedCostUsd),
      now,
      expiresAt
    )) as [number, number, number, number];

    const status = Number(raw[0]);
    if (status === -1) {
      return { allowed: true };
    }

    const limitUsd = microsToUsd(Number(raw[1]));
    const spentUsd = microsToUsd(Number(raw[2]));
    const reservedUsd = microsToUsd(Number(raw[3]));
    const state: ProjectBudgetState = {
      projectId: input.projectId,
      limitUsd,
      spentUsd,
      reservedUsd,
      remainingUsd: Math.max(0, Math.round((limitUsd - spentUsd - reservedUsd) * 1e9) / 1e9),
    };

    if (status === 0) {
      return { allowed: false, reason: 'BUDGET_EXCEEDED', state };
    }

    return { allowed: true, reservationId: input.reservationId, state };
  }

  async settle(input: {
    projectId: string;
    reservationId: string;
    actualCostUsd: number;
  }): Promise<void> {
    const [budgetKey, resHash, expZset] = this.keys(input.projectId);
    await this.client.eval(
      VALKEY_SETTLE_BUDGET_LUA,
      3,
      budgetKey,
      resHash,
      expZset,
      input.reservationId,
      usdToMicros(input.actualCostUsd)
    );
  }

  async release(input: { projectId: string; reservationId: string }): Promise<void> {
    const [budgetKey, resHash, expZset] = this.keys(input.projectId);
    await this.client.eval(
      VALKEY_RELEASE_BUDGET_LUA,
      3,
      budgetKey,
      resHash,
      expZset,
      input.reservationId
    );
  }

  async getBudgetState(projectId: string): Promise<ProjectBudgetState | undefined> {
    const [budgetKey] = this.keys(projectId);
    const raw = (await this.client.eval(VALKEY_GET_BUDGET_LUA, 1, budgetKey)) as
      | [number, number, number]
      | null;
    if (!raw) return undefined;
    const limitUsd = microsToUsd(Number(raw[0]));
    const spentUsd = microsToUsd(Number(raw[1]));
    const reservedUsd = microsToUsd(Number(raw[2]));
    return {
      projectId,
      limitUsd,
      spentUsd,
      reservedUsd,
      remainingUsd: Math.max(0, Math.round((limitUsd - spentUsd - reservedUsd) * 1e9) / 1e9),
    };
  }
}
