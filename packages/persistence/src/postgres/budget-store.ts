import type {
  BudgetReservationInput,
  BudgetReservationResult,
  BudgetStorePort,
  ProjectBudgetState,
} from '@arbitergate/core';
import type { Pool } from 'pg';

/**
 * PostgreSQL 18 atomic BudgetStorePort (Threat Model T-04).
 * Uses row-level transactional locking + conditional `UPDATE budgets ... WHERE spent_usd + reserved_usd + $est <= limit_usd`
 * so concurrent requests can never exceed the configured project budget.
 */
export class PostgresBudgetStore implements BudgetStorePort {
  private readonly pool: Pool;
  private readonly period: string;

  constructor(pool: Pool, options: { period?: string } = {}) {
    this.pool = pool;
    this.period = options.period ?? 'monthly';
  }

  async reserve(input: BudgetReservationInput): Promise<BudgetReservationResult> {
    const client = await this.pool.connect();
    const est = Math.max(0, input.estimatedCostUsd);
    const ttlMs = input.ttlMs ?? 120_000;

    try {
      await client.query('BEGIN');

      // Prune expired reservations for this project and reclaim their reserved_usd atomically
      const expired = await client.query<{ reclaimed: string }>(
        `WITH deleted AS (
           DELETE FROM budget_reservations
           WHERE project_id = $1 AND expires_at <= NOW()
           RETURNING amount_usd
         )
         SELECT COALESCE(SUM(amount_usd), 0)::text AS reclaimed FROM deleted`,
        [input.projectId]
      );
      const reclaimed = Number(expired.rows[0]?.reclaimed ?? 0);
      if (reclaimed > 0) {
        await client.query(
          `UPDATE budgets
           SET reserved_usd = GREATEST(0, reserved_usd - $1), updated_at = NOW()
           WHERE project_id = $2 AND period = $3`,
          [reclaimed, input.projectId, this.period]
        );
      }

      // Check whether a budget row exists for this project
      const existing = await client.query<{
        limit_usd: number;
        spent_usd: number;
        reserved_usd: number;
      }>(
        `SELECT limit_usd, spent_usd, reserved_usd
         FROM budgets
         WHERE project_id = $1 AND period = $2
         FOR UPDATE`,
        [input.projectId, this.period]
      );

      if (existing.rowCount === 0) {
        await client.query('COMMIT');
        return { allowed: true };
      }

      // Conditional atomic reservation
      const updated = await client.query<{
        limit_usd: number;
        spent_usd: number;
        reserved_usd: number;
      }>(
        `UPDATE budgets
         SET reserved_usd = reserved_usd + $1, updated_at = NOW()
         WHERE project_id = $2
           AND period = $3
           AND (spent_usd + reserved_usd + $1) <= (limit_usd + 1e-12)
         RETURNING limit_usd, spent_usd, reserved_usd`,
        [est, input.projectId, this.period]
      );

      if (updated.rowCount === 0) {
        const row = existing.rows[0]!;
        await client.query('COMMIT');
        return {
          allowed: false,
          reason: 'BUDGET_EXCEEDED',
          state: {
            projectId: input.projectId,
            limitUsd: row.limit_usd,
            spentUsd: row.spent_usd,
            reservedUsd: row.reserved_usd,
            remainingUsd: Math.max(0, row.limit_usd - row.spent_usd - row.reserved_usd),
          },
        };
      }

      await client.query(
        `INSERT INTO budget_reservations (reservation_id, project_id, amount_usd, expires_at)
         VALUES ($1, $2, $3, NOW() + ($4 * INTERVAL '1 millisecond'))`,
        [input.reservationId, input.projectId, est, ttlMs]
      );

      const row = updated.rows[0]!;
      await client.query('COMMIT');
      return {
        allowed: true,
        reservationId: input.reservationId,
        state: {
          projectId: input.projectId,
          limitUsd: row.limit_usd,
          spentUsd: row.spent_usd,
          reservedUsd: row.reserved_usd,
          remainingUsd: Math.max(0, row.limit_usd - row.spent_usd - row.reserved_usd),
        },
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async settle(input: {
    projectId: string;
    reservationId: string;
    actualCostUsd: number;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const deleted = await client.query<{ amount_usd: number }>(
        `DELETE FROM budget_reservations
         WHERE reservation_id = $1 AND project_id = $2
         RETURNING amount_usd`,
        [input.reservationId, input.projectId]
      );
      const reservedAmount = deleted.rows[0]?.amount_usd ?? 0;
      await client.query(
        `UPDATE budgets
         SET reserved_usd = GREATEST(0, reserved_usd - $1),
             spent_usd = spent_usd + $2,
             updated_at = NOW()
         WHERE project_id = $3 AND period = $4`,
        [reservedAmount, Math.max(0, input.actualCostUsd), input.projectId, this.period]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async release(input: { projectId: string; reservationId: string }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const deleted = await client.query<{ amount_usd: number }>(
        `DELETE FROM budget_reservations
         WHERE reservation_id = $1 AND project_id = $2
         RETURNING amount_usd`,
        [input.reservationId, input.projectId]
      );
      const reservedAmount = deleted.rows[0]?.amount_usd ?? 0;
      if (reservedAmount > 0) {
        await client.query(
          `UPDATE budgets
           SET reserved_usd = GREATEST(0, reserved_usd - $1), updated_at = NOW()
           WHERE project_id = $2 AND period = $3`,
          [reservedAmount, input.projectId, this.period]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async getBudgetState(projectId: string): Promise<ProjectBudgetState | undefined> {
    const res = await this.pool.query<{
      limit_usd: number;
      spent_usd: number;
      reserved_usd: number;
    }>(
      `SELECT limit_usd, spent_usd, reserved_usd
       FROM budgets
       WHERE project_id = $1 AND period = $2`,
      [projectId, this.period]
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      projectId,
      limitUsd: row.limit_usd,
      spentUsd: row.spent_usd,
      reservedUsd: row.reserved_usd,
      remainingUsd: Math.max(0, row.limit_usd - row.spent_usd - row.reserved_usd),
    };
  }
}
