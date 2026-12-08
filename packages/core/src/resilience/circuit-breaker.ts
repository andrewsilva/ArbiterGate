import type { CircuitState, ModelHealthPort, ModelHealthSnapshot } from '../ports.js';

export interface CircuitBreakerOptions {
  /** Number of consecutive failures in CLOSED state before tripping OPEN. Default: 5. */
  failureThreshold?: number;
  /** Time in ms the circuit stays OPEN before entering HALF_OPEN. Default: 30_000. */
  resetTimeoutMs?: number;
  /** Consecutive successes in HALF_OPEN required to return to CLOSED. Default: 2. */
  successThreshold?: number;
  /** Max concurrent in-flight probes in HALF_OPEN. Default: 1. */
  halfOpenMaxProbes?: number;
  /** Clock provider (ms) for deterministic testing. */
  nowMs?: () => number;
}

interface ProviderCircuitRecord {
  state: CircuitState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  openedAtMs: number | null;
  halfOpenInFlight: number;
  latenciesMs: number[];
  totalRequests: number;
  totalFailures: number;
}

export interface CircuitBreakerSnapshot {
  key: string;
  state: CircuitState;
  consecutiveFailures: number;
  openedAtMs: number | null;
  p95LatencyMs?: number;
  errorRate: number;
}

function computeP95(samples: number[]): number | undefined {
  if (samples.length === 0) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round(sorted[idx]! * 100) / 100;
}

export class ProviderCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly successThreshold: number;
  private readonly halfOpenMaxProbes: number;
  private readonly nowMs: () => number;
  private readonly records = new Map<string, ProviderCircuitRecord>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 5);
    this.resetTimeoutMs = Math.max(100, options.resetTimeoutMs ?? 30_000);
    this.successThreshold = Math.max(1, options.successThreshold ?? 2);
    this.halfOpenMaxProbes = Math.max(1, options.halfOpenMaxProbes ?? 1);
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private getOrCreate(key: string): ProviderCircuitRecord {
    let record = this.records.get(key);
    if (!record) {
      record = {
        state: 'CLOSED',
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        openedAtMs: null,
        halfOpenInFlight: 0,
        latenciesMs: [],
        totalRequests: 0,
        totalFailures: 0,
      };
      this.records.set(key, record);
    }
    return record;
  }

  private refreshState(record: ProviderCircuitRecord): CircuitState {
    if (
      record.state === 'OPEN' &&
      record.openedAtMs !== null &&
      this.nowMs() - record.openedAtMs >= this.resetTimeoutMs
    ) {
      record.state = 'HALF_OPEN';
      record.consecutiveSuccesses = 0;
      record.halfOpenInFlight = 0;
    }
    return record.state;
  }

  getState(key: string): CircuitState {
    const record = this.records.get(key);
    if (!record) return 'CLOSED';
    return this.refreshState(record);
  }

  /**
   * Attempts to acquire permission to call the provider.
   * In HALF_OPEN state, reserves a probe slot until recordSuccess/recordFailure is called.
   */
  tryAcquire(key: string): boolean {
    const record = this.getOrCreate(key);
    const state = this.refreshState(record);
    if (state === 'CLOSED') {
      return true;
    }
    if (state === 'OPEN') {
      return false;
    }
    if (record.halfOpenInFlight < this.halfOpenMaxProbes) {
      record.halfOpenInFlight++;
      return true;
    }
    return false;
  }

  recordSuccess(key: string, latencyMs?: number): void {
    const record = this.getOrCreate(key);
    const state = this.refreshState(record);
    record.totalRequests++;
    record.consecutiveFailures = 0;

    if (latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs >= 0) {
      record.latenciesMs.push(latencyMs);
      if (record.latenciesMs.length > 100) {
        record.latenciesMs.shift();
      }
    }

    if (state === 'HALF_OPEN') {
      record.halfOpenInFlight = Math.max(0, record.halfOpenInFlight - 1);
      record.consecutiveSuccesses++;
      if (record.consecutiveSuccesses >= this.successThreshold) {
        record.state = 'CLOSED';
        record.openedAtMs = null;
        record.consecutiveSuccesses = 0;
      }
    }
  }

  recordFailure(key: string): void {
    const record = this.getOrCreate(key);
    const state = this.refreshState(record);
    record.totalRequests++;
    record.totalFailures++;
    record.consecutiveSuccesses = 0;

    if (state === 'HALF_OPEN') {
      record.halfOpenInFlight = Math.max(0, record.halfOpenInFlight - 1);
      record.state = 'OPEN';
      record.openedAtMs = this.nowMs();
      record.consecutiveFailures = this.failureThreshold;
      return;
    }

    record.consecutiveFailures++;
    if (record.consecutiveFailures >= this.failureThreshold) {
      record.state = 'OPEN';
      record.openedAtMs = this.nowMs();
    }
  }

  getSnapshot(key: string): CircuitBreakerSnapshot {
    const record = this.records.get(key);
    if (!record) {
      return {
        key,
        state: 'CLOSED',
        consecutiveFailures: 0,
        openedAtMs: null,
        errorRate: 0,
      };
    }
    const state = this.refreshState(record);
    const p95LatencyMs = computeP95(record.latenciesMs);
    return {
      key,
      state,
      consecutiveFailures: record.consecutiveFailures,
      openedAtMs: record.openedAtMs,
      ...(p95LatencyMs !== undefined ? { p95LatencyMs } : {}),
      errorRate: record.totalRequests > 0 ? record.totalFailures / record.totalRequests : 0,
    };
  }

  listSnapshots(): CircuitBreakerSnapshot[] {
    return Array.from(this.records.keys()).map((key) => this.getSnapshot(key));
  }

  forceOpen(key: string): void {
    const record = this.getOrCreate(key);
    record.state = 'OPEN';
    record.consecutiveFailures = this.failureThreshold;
    record.openedAtMs = this.nowMs();
    record.halfOpenInFlight = 0;
  }

  reset(key?: string): void {
    if (key) {
      this.records.delete(key);
    } else {
      this.records.clear();
    }
  }

  /**
   * Adapts this per-provider / per-model CircuitBreaker to `ModelHealthPort` for Stage 5 of `RoutingEngine`.
   */
  asModelHealthPort(fallbackHealthPort?: ModelHealthPort): ModelHealthPort {
    return {
      getHealth: (modelId: string): ModelHealthSnapshot | undefined => {
        const external = fallbackHealthPort?.getHealth(modelId);
        const providerKey = modelId.includes('/') ? modelId.slice(0, modelId.indexOf('/')) : modelId;
        const modelSnap = this.records.has(modelId) ? this.getSnapshot(modelId) : undefined;
        const providerSnap = this.getSnapshot(providerKey);
        const snap = modelSnap?.state === 'OPEN' ? modelSnap : providerSnap;

        if (external && (external.circuitState === 'OPEN' || !external.available)) {
          return external;
        }
        if (snap.state === 'OPEN') {
          return {
            modelId,
            circuitState: 'OPEN',
            available: false,
            ...(snap.p95LatencyMs !== undefined ? { p95LatencyMs: snap.p95LatencyMs } : {}),
            errorRate: snap.errorRate,
          };
        }
        return {
          modelId,
          circuitState: modelSnap?.state === 'HALF_OPEN' ? 'HALF_OPEN' : snap.state,
          available: external?.available ?? true,
          ...(external?.p95LatencyMs !== undefined
            ? { p95LatencyMs: external.p95LatencyMs }
            : snap.p95LatencyMs !== undefined
              ? { p95LatencyMs: snap.p95LatencyMs }
              : {}),
          errorRate: external?.errorRate ?? snap.errorRate,
        };
      },
    };
  }
}
