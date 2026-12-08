import type {
  BudgetReservationInput,
  BudgetReservationResult,
  BudgetStorePort,
  ProjectBudgetConfig,
  ProjectBudgetState,
  RateLimitCheckInput,
  RateLimitResult,
  RateLimiterPort,
} from '../ports.js';

interface ReservationRecord {
  amountUsd: number;
  expiresAtMs: number;
}

interface ProjectLedger {
  limitUsd: number;
  spentUsd: number;
  reservations: Map<string, ReservationRecord>;
}

/**
 * Single-process atomic in-memory BudgetStorePort.
 * Guarantees zero TOCTOU race across concurrent async calls within a gateway process
 * by performing check-and-reserve synchronously before awaiting anything.
 */
export class InMemoryBudgetStore implements BudgetStorePort {
  private readonly ledgers = new Map<string, ProjectLedger>();
  private readonly nowMs: () => number;

  constructor(configs: ProjectBudgetConfig[] = [], options: { nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
    for (const cfg of configs) {
      this.configureProject(cfg);
    }
  }

  configureProject(config: ProjectBudgetConfig): void {
    this.ledgers.set(config.projectId, {
      limitUsd: config.limitUsd,
      spentUsd: config.spentUsd ?? 0,
      reservations: new Map(),
    });
  }

  async setBudget(input: {
    projectId: string;
    limitUsd: number;
    resetSpent?: boolean;
  }): Promise<ProjectBudgetState> {
    const existing = this.ledgers.get(input.projectId);
    if (!existing) {
      const created: ProjectLedger = {
        limitUsd: input.limitUsd,
        spentUsd: 0,
        reservations: new Map(),
      };
      this.ledgers.set(input.projectId, created);
      return this.toState(input.projectId, created);
    }
    this.pruneExpired(existing);
    existing.limitUsd = input.limitUsd;
    if (input.resetSpent) {
      existing.spentUsd = 0;
    }
    return this.toState(input.projectId, existing);
  }

  private pruneExpired(ledger: ProjectLedger): void {
    const now = this.nowMs();
    for (const [resId, rec] of ledger.reservations.entries()) {
      if (rec.expiresAtMs <= now) {
        ledger.reservations.delete(resId);
      }
    }
  }

  private computeReserved(ledger: ProjectLedger): number {
    let total = 0;
    for (const rec of ledger.reservations.values()) {
      total += rec.amountUsd;
    }
    return Math.round(total * 1e9) / 1e9;
  }

  private toState(projectId: string, ledger: ProjectLedger): ProjectBudgetState {
    const reservedUsd = this.computeReserved(ledger);
    const spentUsd = Math.round(ledger.spentUsd * 1e9) / 1e9;
    const remainingUsd = Math.max(0, Math.round((ledger.limitUsd - spentUsd - reservedUsd) * 1e9) / 1e9);
    return {
      projectId,
      limitUsd: ledger.limitUsd,
      spentUsd,
      reservedUsd,
      remainingUsd,
    };
  }

  async reserve(input: BudgetReservationInput): Promise<BudgetReservationResult> {
    const ledger = this.ledgers.get(input.projectId);
    if (!ledger) {
      // Unconfigured project has no active cap; allow without reservation
      return { allowed: true };
    }

    this.pruneExpired(ledger);
    const reservedUsd = this.computeReserved(ledger);
    const est = Math.max(0, input.estimatedCostUsd);

    if (ledger.spentUsd + reservedUsd + est > ledger.limitUsd + 1e-12) {
      return {
        allowed: false,
        reason: 'BUDGET_EXCEEDED',
        state: this.toState(input.projectId, ledger),
      };
    }

    ledger.reservations.set(input.reservationId, {
      amountUsd: est,
      expiresAtMs: this.nowMs() + (input.ttlMs ?? 120_000),
    });

    return {
      allowed: true,
      reservationId: input.reservationId,
      state: this.toState(input.projectId, ledger),
    };
  }

  async settle(input: {
    projectId: string;
    reservationId: string;
    actualCostUsd: number;
  }): Promise<void> {
    const ledger = this.ledgers.get(input.projectId);
    if (!ledger) return;
    ledger.reservations.delete(input.reservationId);
    ledger.spentUsd = Math.round((ledger.spentUsd + Math.max(0, input.actualCostUsd)) * 1e9) / 1e9;
  }

  async release(input: { projectId: string; reservationId: string }): Promise<void> {
    const ledger = this.ledgers.get(input.projectId);
    if (!ledger) return;
    ledger.reservations.delete(input.reservationId);
  }

  async getBudgetState(projectId: string): Promise<ProjectBudgetState | undefined> {
    const ledger = this.ledgers.get(projectId);
    if (!ledger) return undefined;
    this.pruneExpired(ledger);
    return this.toState(projectId, ledger);
  }
}

interface RateWindow {
  count: number;
  resetAtMs: number;
}

export class InMemoryRateLimiter implements RateLimiterPort {
  private readonly windows = new Map<string, RateWindow>();
  private readonly nowMs: () => number;

  constructor(options: { nowMs?: () => number } = {}) {
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async checkAndConsume(input: RateLimitCheckInput): Promise<RateLimitResult> {
    const now = this.nowMs();
    let win = this.windows.get(input.key);
    if (!win || win.resetAtMs <= now) {
      win = { count: 0, resetAtMs: now + input.windowMs };
      this.windows.set(input.key, win);
    }

    if (win.count >= input.limit) {
      return {
        allowed: false,
        remaining: 0,
        resetAtMs: win.resetAtMs,
        retryAfterMs: Math.max(1, win.resetAtMs - now),
      };
    }

    win.count++;
    return {
      allowed: true,
      remaining: Math.max(0, input.limit - win.count),
      resetAtMs: win.resetAtMs,
    };
  }
}
