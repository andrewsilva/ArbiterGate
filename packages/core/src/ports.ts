import type {
  EvaluationProfile,
  ModelTaskEvaluationMetric,
  RoutingDecisionTrace,
  TaskCategory,
} from '@arbitergate/contracts';

export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface ModelHealthSnapshot {
  modelId: string;
  circuitState: CircuitState;
  available: boolean;
  /** Observed P95 inference latency in milliseconds (used by lowest-latency strategy). */
  p95LatencyMs?: number;
  errorRate?: number;
}

export interface ModelHealthPort {
  getHealth(modelId: string): ModelHealthSnapshot | undefined;
}

export interface EvaluationProfilePort {
  getProfile(): EvaluationProfile | undefined;
  getMetric(modelId: string, taskCategory: TaskCategory): ModelTaskEvaluationMetric | undefined;
}

export interface TelemetryEvent {
  requestId: string;
  projectId: string;
  trace: RoutingDecisionTrace;
  status: 'ok' | 'error';
  totalLatencyMs: number;
  gatewayOverheadMs?: number;
  upstreamLatencyMs?: number;
  ttftMs?: number;
  executedModelId?: string;
  executedProvider?: string;
  attempts?: number;
  fallbackUsed?: boolean;
  escalated?: boolean;
  escalationTrigger?: string;
  escalationHops?: number;
  cacheStatus?: 'hit' | 'miss' | 'bypass';
  stream?: boolean;
  promptTokens?: number;
  completionTokens?: number;
  estimatedCostUsd?: number;
  errorCode?: string;
}

export interface TelemetrySinkPort {
  emit(event: TelemetryEvent): void | Promise<void>;
}

export interface RoutingClock {
  nowMs(): number;
  nowIso(): string;
}

export interface IdGenerator {
  nextDecisionId(): string;
}

export interface RateLimitCheckInput {
  key: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAtMs: number;
  retryAfterMs?: number;
}

export interface RateLimiterPort {
  checkAndConsume(input: RateLimitCheckInput): Promise<RateLimitResult>;
}

export interface ProjectBudgetConfig {
  projectId: string;
  limitUsd: number;
  spentUsd?: number;
}

export interface ProjectBudgetState {
  projectId: string;
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number;
}

export interface BudgetReservationInput {
  projectId: string;
  reservationId: string;
  estimatedCostUsd: number;
  ttlMs?: number;
}

export interface BudgetReservationResult {
  allowed: boolean;
  reservationId?: string;
  state?: ProjectBudgetState;
  reason?: 'BUDGET_EXCEEDED' | 'BUDGET_NOT_CONFIGURED';
}

export interface BudgetStorePort {
  reserve(input: BudgetReservationInput): Promise<BudgetReservationResult>;
  settle(input: {
    projectId: string;
    reservationId: string;
    actualCostUsd: number;
  }): Promise<void>;
  release(input: { projectId: string; reservationId: string }): Promise<void>;
  getBudgetState(projectId: string): Promise<ProjectBudgetState | undefined>;
  setBudget?(input: {
    projectId: string;
    limitUsd: number;
    resetSpent?: boolean;
  }): Promise<ProjectBudgetState>;
}

export class InMemoryEvaluationProfileStore implements EvaluationProfilePort {
  private profile: EvaluationProfile | undefined;

  constructor(initialProfile?: EvaluationProfile) {
    this.profile = initialProfile;
  }

  setProfile(profile: EvaluationProfile): void {
    this.profile = profile;
  }

  getProfile(): EvaluationProfile | undefined {
    return this.profile;
  }

  getMetric(modelId: string, taskCategory: TaskCategory): ModelTaskEvaluationMetric | undefined {
    return this.profile?.metrics.find(
      (m) => m.modelId === modelId && m.taskCategory === taskCategory
    );
  }
}
