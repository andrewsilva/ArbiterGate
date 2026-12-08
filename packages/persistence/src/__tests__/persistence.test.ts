import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  VALKEY_RATE_LIMIT_LUA,
  VALKEY_RELEASE_BUDGET_LUA,
  VALKEY_RESERVE_BUDGET_LUA,
  VALKEY_SETTLE_BUDGET_LUA,
  ValkeyBudgetStore,
  ValkeyRateLimiter,
  apiKeys,
  budgetReservations,
  budgets,
  models,
  policies,
  projects,
  routingDecisions,
  usageRecords,
  type ValkeyEvalClient,
} from '../index.js';

/**
 * Deterministic in-process mock of Valkey Lua script execution for unit verification
 * (proves key scoping, micro-USD conversion, and atomic reserve/settle/release semantics).
 */
class MockValkeyClient implements ValkeyEvalClient {
  private readonly counters = new Map<string, { count: number; expiresAt: number }>();
  private readonly budgets = new Map<
    string,
    { limit: number; spent: number; reserved: number; reservations: Map<string, { amt: number; exp: number }> }
  >();

  async eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown> {
    const keys = args.slice(0, numkeys).map(String);
    const argv = args.slice(numkeys);

    if (script === VALKEY_RATE_LIMIT_LUA) {
      const key = keys[0]!;
      const limit = Number(argv[0]);
      const windowMs = Number(argv[1]);
      const now = Date.now();
      let entry = this.counters.get(key);
      if (!entry || entry.expiresAt <= now) {
        entry = { count: 0, expiresAt: now + windowMs };
        this.counters.set(key, entry);
      }
      entry.count++;
      const ttl = Math.max(1, entry.expiresAt - now);
      return [entry.count <= limit ? 1 : 0, entry.count, ttl];
    }

    if (script.includes("HSET', KEYS[1], 'limit_micros'")) {
      const key = keys[0]!;
      this.budgets.set(key, {
        limit: Number(argv[0]),
        spent: Number(argv[1]),
        reserved: 0,
        reservations: new Map(),
      });
      return 1;
    }

    if (script === VALKEY_RESERVE_BUDGET_LUA) {
      const budgetKey = keys[0]!;
      const resId = String(argv[0]);
      const est = Number(argv[1]);
      const nowMs = Number(argv[2]);
      const expMs = Number(argv[3]);
      const rec = this.budgets.get(budgetKey);
      if (!rec) return [-1, 0, 0, 0];

      for (const [id, r] of rec.reservations.entries()) {
        if (r.exp <= nowMs) {
          rec.reserved = Math.max(0, rec.reserved - r.amt);
          rec.reservations.delete(id);
        }
      }

      if (rec.spent + rec.reserved + est > rec.limit) {
        return [0, rec.limit, rec.spent, rec.reserved];
      }
      rec.reserved += est;
      rec.reservations.set(resId, { amt: est, exp: expMs });
      return [1, rec.limit, rec.spent, rec.reserved];
    }

    if (script === VALKEY_SETTLE_BUDGET_LUA) {
      const rec = this.budgets.get(keys[0]!);
      if (!rec) return [0, 0];
      const resId = String(argv[0]);
      const actual = Number(argv[1]);
      const r = rec.reservations.get(resId);
      if (r) {
        rec.reserved = Math.max(0, rec.reserved - r.amt);
        rec.reservations.delete(resId);
      }
      rec.spent += actual;
      return [rec.spent, rec.reserved];
    }

    if (script === VALKEY_RELEASE_BUDGET_LUA) {
      const rec = this.budgets.get(keys[0]!);
      if (!rec) return 0;
      const resId = String(argv[0]);
      const r = rec.reservations.get(resId);
      if (r) {
        rec.reserved = Math.max(0, rec.reserved - r.amt);
        rec.reservations.delete(resId);
      }
      return rec.reserved;
    }

    const rec = this.budgets.get(keys[0]!);
    if (!rec) return null;
    return [rec.limit, rec.spent, rec.reserved];
  }
}

describe('@arbitergate/persistence', () => {
  it('defines all required Drizzle ORM PostgreSQL 18 tables and matching SQL migration', async () => {
    const tableNames = [
      getTableName(projects),
      getTableName(apiKeys),
      getTableName(models),
      getTableName(policies),
      getTableName(usageRecords),
      getTableName(routingDecisions),
      getTableName(budgets),
      getTableName(budgetReservations),
    ];

    expect(tableNames).toEqual([
      'projects',
      'api_keys',
      'models',
      'policies',
      'usage_records',
      'routing_decisions',
      'budgets',
      'budget_reservations',
    ]);

    const currentDir = dirname(fileURLToPath(import.meta.url));
    const sqlPath = resolve(currentDir, '../../migrations/0001_initial_schema.sql');
    const sql = await readFile(sqlPath, 'utf8');
    for (const table of tableNames) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
  });

  it('enforces atomic Valkey budget reservation across 20 concurrent requests for a 5-request cap (T-04)', async () => {
    const mockClient = new MockValkeyClient();
    const store = new ValkeyBudgetStore(mockClient);
    await store.configureProject('proj_valkey', 0.05);

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        store.reserve({
          projectId: 'proj_valkey',
          reservationId: `vr_${i}`,
          estimatedCostUsd: 0.01,
        })
      )
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(results.filter((r) => !r.allowed)).toHaveLength(15);

    // Settle one reservation with lower actual cost -> frees room for a new request
    await store.settle({ projectId: 'proj_valkey', reservationId: 'vr_0', actualCostUsd: 0.002 });
    const state = await store.getBudgetState('proj_valkey');
    expect(state?.spentUsd).toBeCloseTo(0.002, 6);
    expect(state?.reservedUsd).toBeCloseTo(0.04, 6);
    expect(state?.remainingUsd).toBeCloseTo(0.008, 6);
  });

  it('enforces atomic Valkey rate limiting per project/API key', async () => {
    const mockClient = new MockValkeyClient();
    const limiter = new ValkeyRateLimiter(mockClient);

    const r1 = await limiter.checkAndConsume({ key: 'proj_a:k1', limit: 2, windowMs: 60_000 });
    const r2 = await limiter.checkAndConsume({ key: 'proj_a:k1', limit: 2, windowMs: 60_000 });
    const r3 = await limiter.checkAndConsume({ key: 'proj_a:k1', limit: 2, windowMs: 60_000 });
    const otherTenant = await limiter.checkAndConsume({
      key: 'proj_b:k2',
      limit: 2,
      windowMs: 60_000,
    });

    expect(r1.allowed).toBe(true);
    expect(r2.allowed).toBe(true);
    expect(r3.allowed).toBe(false);
    expect(otherTenant.allowed).toBe(true);
  });
});
