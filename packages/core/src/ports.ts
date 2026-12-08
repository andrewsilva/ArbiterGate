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
