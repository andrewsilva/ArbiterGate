import type { ModelDescriptor } from '@arbitergate/contracts';
import type { ProviderCircuitBreaker } from './circuit-breaker.js';

export interface RetryPolicyOptions {
  /** Max retries per individual candidate model (after initial attempt). Default: 1. */
  maxRetriesPerCandidate?: number;
  /** Hard cap on total upstream attempts across all retries + fallbacks (Threat Model T-06). Default: 3. */
  maxTotalAttempts?: number;
  /** Base backoff delay in ms. Default: 100. */
  baseBackoffMs?: number;
  /** Maximum backoff delay in ms. Default: 2_000. */
  maxBackoffMs?: number;
  /** Global request deadline in ms across all attempts. Default: 60_000. */
  globalDeadlineMs?: number;
  /** Random generator [0, 1) for deterministic jitter tests. */
  random?: () => number;
  /** Clock provider (ms). */
  nowMs?: () => number;
  /** Sleep implementation (cancellable via AbortSignal). */
  sleepFn?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface AttemptRecord {
  modelId: string;
  provider: string;
  attemptNumber: number;
  outcome: 'success' | 'retryable_error' | 'non_retryable_error' | 'circuit_open';
  latencyMs: number;
  errorCode?: string;
}

export interface BufferedExecutionResult<T> {
  result: T;
  executedModel: ModelDescriptor;
  attempts: AttemptRecord[];
  fallbackUsed: boolean;
}

export interface StreamExecutionResult<TChunk> {
  firstChunk: IteratorResult<TChunk>;
  iterator: AsyncIterator<TChunk>;
  executedModel: ModelDescriptor;
  attempts: AttemptRecord[];
  fallbackUsed: boolean;
  cleanup: () => void;
}

interface ErrorLike {
  retryable?: boolean;
  code?: string;
  retryAfterMs?: number;
  httpStatus?: number;
}

function inspectError(err: unknown): ErrorLike {
  if (typeof err === 'object' && err !== null) {
    const obj = err as Record<string, unknown>;
    return {
      retryable: typeof obj['retryable'] === 'boolean' ? obj['retryable'] : undefined,
      code: typeof obj['code'] === 'string' ? obj['code'] : undefined,
      retryAfterMs: typeof obj['retryAfterMs'] === 'number' ? obj['retryAfterMs'] : undefined,
      httpStatus: typeof obj['httpStatus'] === 'number' ? obj['httpStatus'] : undefined,
    };
  }
  return {};
}

function shouldTripCircuit(err: unknown): boolean {
  const info = inspectError(err);
  if (info.code === 'stream_aborted' || info.code === 'invalid_request' || info.code === 'model_not_found') {
    return false;
  }
  return info.retryable === true || info.code === 'upstream_5xx' || info.code === 'timeout' || info.code === 'network_error';
}

function isRetryableError(err: unknown): boolean {
  const info = inspectError(err);
  if (info.code === 'stream_aborted') return false;
  return info.retryable === true;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('Aborted during backoff'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted during backoff'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createDeadlineController(
  callerSignal: AbortSignal | undefined,
  globalDeadlineMs: number,
  nowMs: () => number
): {
  signal: AbortSignal;
  remainingMs: () => number;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const deadlineAt = nowMs() + globalDeadlineMs;

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason ?? new Error('Caller aborted request'));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    const err = new Error(`Global request deadline (${globalDeadlineMs}ms) exceeded`);
    err.name = 'TimeoutError';
    controller.abort(err);
  }, globalDeadlineMs);

  return {
    signal: controller.signal,
    remainingMs: () => Math.max(0, deadlineAt - nowMs()),
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

/**
 * Stage 9: Execute & Guard.
 * Coordinates per-provider Circuit Breaker, bounded retries with exponential backoff + jitter,
 * global request deadline propagation, and strictly policy-safe fallback (pre-first-chunk only).
 */
export class ResilientExecutor {
  private readonly circuitBreaker: ProviderCircuitBreaker;
  private readonly maxRetriesPerCandidate: number;
  private readonly maxTotalAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly globalDeadlineMs: number;
  private readonly random: () => number;
  private readonly nowMs: () => number;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(circuitBreaker: ProviderCircuitBreaker, options: RetryPolicyOptions = {}) {
    this.circuitBreaker = circuitBreaker;
    this.maxRetriesPerCandidate = Math.max(0, options.maxRetriesPerCandidate ?? 1);
    this.maxTotalAttempts = Math.max(1, options.maxTotalAttempts ?? 3);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 100);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 2_000);
    this.globalDeadlineMs = Math.max(50, options.globalDeadlineMs ?? 60_000);
    this.random = options.random ?? Math.random;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  private computeBackoffMs(retryIndex: number, retryAfterMs: number | undefined, remainingMs: number): number {
    const expCap = Math.min(this.maxBackoffMs, this.baseBackoffMs * Math.pow(2, retryIndex));
    const jittered = Math.floor(expCap * this.random());
    const target = retryAfterMs !== undefined ? Math.min(this.maxBackoffMs, retryAfterMs) : jittered;
    return Math.min(target, Math.max(0, remainingMs - 10));
  }

  async executeBuffered<T>(
    candidates: ModelDescriptor[],
    invoke: (model: ModelDescriptor, context: { signal: AbortSignal; timeoutMs: number }) => Promise<T>,
    callerSignal?: AbortSignal
  ): Promise<BufferedExecutionResult<T>> {
    if (candidates.length === 0) {
      throw new Error('ResilientExecutor requires at least one policy-compliant candidate.');
    }

    const deadline = createDeadlineController(callerSignal, this.globalDeadlineMs, this.nowMs);
    const attempts: AttemptRecord[] = [];
    let totalUpstreamAttempts = 0;
    let lastError: unknown;

    try {
      for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
        const model = candidates[cIdx]!;
        const providerKey = model.provider;

        for (let retry = 0; retry <= this.maxRetriesPerCandidate; retry++) {
          if (totalUpstreamAttempts >= this.maxTotalAttempts) {
            break;
          }
          if (deadline.signal.aborted || deadline.remainingMs() <= 0) {
            throw lastError ?? deadline.signal.reason ?? new Error('Request deadline exceeded');
          }

          if (!this.circuitBreaker.tryAcquire(providerKey)) {
            attempts.push({
              modelId: model.id,
              provider: providerKey,
              attemptNumber: totalUpstreamAttempts + 1,
              outcome: 'circuit_open',
              latencyMs: 0,
              errorCode: 'circuit_open',
            });
            break; // Skip immediately to next policy-safe fallback candidate
          }

          totalUpstreamAttempts++;
          const attemptStart = this.nowMs();
          try {
            const result = await invoke(model, {
              signal: deadline.signal,
              timeoutMs: Math.max(1, deadline.remainingMs()),
            });
            const latencyMs = Math.max(0, this.nowMs() - attemptStart);
            this.circuitBreaker.recordSuccess(providerKey, latencyMs);
            attempts.push({
              modelId: model.id,
              provider: providerKey,
              attemptNumber: totalUpstreamAttempts,
              outcome: 'success',
              latencyMs,
            });
            return {
              result,
              executedModel: model,
              attempts,
              fallbackUsed: cIdx > 0,
            };
          } catch (err) {
            const latencyMs = Math.max(0, this.nowMs() - attemptStart);
            lastError = err;
            const info = inspectError(err);

            if (shouldTripCircuit(err)) {
              this.circuitBreaker.recordFailure(providerKey);
            }

            const retryable = isRetryableError(err);
            attempts.push({
              modelId: model.id,
              provider: providerKey,
              attemptNumber: totalUpstreamAttempts,
              outcome: retryable ? 'retryable_error' : 'non_retryable_error',
              latencyMs,
              ...(info.code ? { errorCode: info.code } : {}),
            });

            if (callerSignal?.aborted || info.code === 'stream_aborted') {
              throw err;
            }

            // Non-retryable client errors (e.g. 400 invalid_request) should fail immediately without pointless fallback
            if (!retryable && info.httpStatus !== undefined && info.httpStatus >= 400 && info.httpStatus < 500 && info.httpStatus !== 429 && info.httpStatus !== 408) {
              throw err;
            }

            const canRetrySameCandidate =
              retryable &&
              retry < this.maxRetriesPerCandidate &&
              totalUpstreamAttempts < this.maxTotalAttempts &&
              this.circuitBreaker.getState(providerKey) !== 'OPEN';

            if (canRetrySameCandidate && deadline.remainingMs() > 15) {
              const delayMs = this.computeBackoffMs(retry, info.retryAfterMs, deadline.remainingMs());
              if (delayMs > 0) {
                await this.sleepFn(delayMs, deadline.signal);
              }
            } else {
              break; // Move to next policy-safe fallback candidate
            }
          }
        }

        if (totalUpstreamAttempts >= this.maxTotalAttempts) {
          break;
        }
      }

      throw lastError ?? new Error('All policy-compliant candidates failed or had open circuit breakers.');
    } finally {
      deadline.cleanup();
    }
  }

  /**
   * Opens a streaming candidate and pulls ONLY the first chunk under policy-safe retry/fallback.
   * Once the first chunk is returned, caller owns the iterator — NO fallback is ever performed post-first-chunk (ADR-0004 & T-08).
   */
  async openStreamPreFirstChunk<TChunk>(
    candidates: ModelDescriptor[],
    createStream: (
      model: ModelDescriptor,
      context: { signal: AbortSignal; timeoutMs: number }
    ) => AsyncIterable<TChunk>,
    callerSignal?: AbortSignal
  ): Promise<StreamExecutionResult<TChunk>> {
    if (candidates.length === 0) {
      throw new Error('ResilientExecutor requires at least one policy-compliant candidate.');
    }

    const deadline = createDeadlineController(callerSignal, this.globalDeadlineMs, this.nowMs);
    const attempts: AttemptRecord[] = [];
    let totalUpstreamAttempts = 0;
    let lastError: unknown;

    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const model = candidates[cIdx]!;
      const providerKey = model.provider;

      for (let retry = 0; retry <= this.maxRetriesPerCandidate; retry++) {
        if (totalUpstreamAttempts >= this.maxTotalAttempts) {
          break;
        }
        if (deadline.signal.aborted || deadline.remainingMs() <= 0) {
          deadline.cleanup();
          throw lastError ?? deadline.signal.reason ?? new Error('Request deadline exceeded');
        }

        if (!this.circuitBreaker.tryAcquire(providerKey)) {
          attempts.push({
            modelId: model.id,
            provider: providerKey,
            attemptNumber: totalUpstreamAttempts + 1,
            outcome: 'circuit_open',
            latencyMs: 0,
            errorCode: 'circuit_open',
          });
          break;
        }

        totalUpstreamAttempts++;
        const attemptStart = this.nowMs();
        const iterator = createStream(model, {
          signal: deadline.signal,
          timeoutMs: Math.max(1, deadline.remainingMs()),
        })[Symbol.asyncIterator]();

        try {
          const firstChunk = await iterator.next();
          const latencyMs = Math.max(0, this.nowMs() - attemptStart);
          this.circuitBreaker.recordSuccess(providerKey, latencyMs);
          attempts.push({
            modelId: model.id,
            provider: providerKey,
            attemptNumber: totalUpstreamAttempts,
            outcome: 'success',
            latencyMs,
          });
          return {
            firstChunk,
            iterator,
            executedModel: model,
            attempts,
            fallbackUsed: cIdx > 0,
            cleanup: deadline.cleanup,
          };
        } catch (err) {
          if (typeof iterator.return === 'function') {
            await iterator.return().catch(() => undefined);
          }
          const latencyMs = Math.max(0, this.nowMs() - attemptStart);
          lastError = err;
          const info = inspectError(err);

          if (shouldTripCircuit(err)) {
            this.circuitBreaker.recordFailure(providerKey);
          }

          const retryable = isRetryableError(err);
          attempts.push({
            modelId: model.id,
            provider: providerKey,
            attemptNumber: totalUpstreamAttempts,
            outcome: retryable ? 'retryable_error' : 'non_retryable_error',
            latencyMs,
            ...(info.code ? { errorCode: info.code } : {}),
          });

          if (callerSignal?.aborted || info.code === 'stream_aborted') {
            deadline.cleanup();
            throw err;
          }

          if (!retryable && info.httpStatus !== undefined && info.httpStatus >= 400 && info.httpStatus < 500 && info.httpStatus !== 429 && info.httpStatus !== 408) {
            deadline.cleanup();
            throw err;
          }

          const canRetrySameCandidate =
            retryable &&
            retry < this.maxRetriesPerCandidate &&
            totalUpstreamAttempts < this.maxTotalAttempts &&
            this.circuitBreaker.getState(providerKey) !== 'OPEN';

          if (canRetrySameCandidate && deadline.remainingMs() > 15) {
            const delayMs = this.computeBackoffMs(retry, info.retryAfterMs, deadline.remainingMs());
            if (delayMs > 0) {
              try {
                await this.sleepFn(delayMs, deadline.signal);
              } catch (sleepErr) {
                deadline.cleanup();
                throw sleepErr;
              }
            }
          } else {
            break;
          }
        }
      }

      if (totalUpstreamAttempts >= this.maxTotalAttempts) {
        break;
      }
    }

    deadline.cleanup();
    throw lastError ?? new Error('All policy-compliant streaming candidates failed.');
  }
}
