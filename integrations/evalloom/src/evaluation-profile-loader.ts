import { readFile } from 'node:fs/promises';
import {
  EvaluationProfileSchema,
  type EvaluationProfile,
  type ModelTaskEvaluationMetric,
  type TaskCategory,
} from '@arbitergate/contracts';
import type { EvaluationProfilePort } from '@arbitergate/core';

export interface EvalLoomProfileLoaderOptions {
  /** Optional local versioned JSON file path for 100% standalone operation. */
  filePath?: string;
  /** Optional EvalLoom API base URL (e.g. "http://127.0.0.1:3001"). */
  endpoint?: string;
  apiKey?: string;
  projectId?: string;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
}

interface RawEvalLoomExperimentResponse {
  version?: string;
  generatedAt?: string;
  source?: string;
  metrics?: unknown[];
  experiments?: Array<{
    id: string;
    completedAt?: string;
    taskCategory?: TaskCategory;
    results?: Array<{
      modelId: string;
      passRate: number;
      avgScore: number;
      p95LatencyMs: number;
      avgCostPer1kTokensUsd: number;
      sampleSize: number;
    }>;
  }>;
}

/**
 * Inbound EvaluationProfilePort (ADR-0006).
 * Loads versioned EvaluationProfiles from a local JSON file (standalone) or polls EvalLoom's
 * experiments API into an in-memory cache with graceful stale-cache fallback on outage.
 */
export class EvalLoomProfileLoader implements EvaluationProfilePort {
  private readonly filePath?: string;
  private readonly endpoint?: string;
  private readonly apiKey?: string;
  private readonly projectId?: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;
  private cachedProfile?: EvaluationProfile;
  private lastSyncError?: string;
  private timer?: ReturnType<typeof setInterval>;

  constructor(options: EvalLoomProfileLoaderOptions = {}) {
    this.filePath = options.filePath;
    this.endpoint = options.endpoint?.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.projectId = options.projectId;
    this.requestTimeoutMs = Math.max(200, options.requestTimeoutMs ?? 3_000);
    this.fetchFn = options.fetchFn ?? fetch;

    if (options.pollIntervalMs && options.pollIntervalMs > 0) {
      this.timer = setInterval(() => {
        void this.syncFromRemote();
      }, options.pollIntervalMs);
      this.timer.unref?.();
    }
  }

  getProfile(): EvaluationProfile | undefined {
    return this.cachedProfile;
  }

  getMetric(modelId: string, taskCategory: TaskCategory): ModelTaskEvaluationMetric | undefined {
    return this.cachedProfile?.metrics.find(
      (m) => m.modelId === modelId && m.taskCategory === taskCategory
    );
  }

  getLastSyncError(): string | undefined {
    return this.lastSyncError;
  }

  setProfile(profile: EvaluationProfile): void {
    this.cachedProfile = EvaluationProfileSchema.parse(profile);
    this.lastSyncError = undefined;
  }

  async loadFromFile(pathOverride?: string): Promise<EvaluationProfile> {
    const targetPath = pathOverride ?? this.filePath;
    if (!targetPath) {
      throw new Error('No EvaluationProfile filePath configured.');
    }
    const rawText = await readFile(targetPath, 'utf8');
    const parsed = EvaluationProfileSchema.parse(JSON.parse(rawText) as unknown);
    this.cachedProfile = parsed;
    this.lastSyncError = undefined;
    return parsed;
  }

  /**
   * Syncs aggregated evaluation metrics from EvalLoom (`GET /v1/projects/:projectId/experiments`).
   * Fail-open with graceful stale-cache fallback: if EvalLoom is down, retains previous cached profile.
   */
  async syncFromRemote(): Promise<EvaluationProfile | undefined> {
    if (!this.endpoint || !this.projectId) {
      return this.cachedProfile;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      const url = `${this.endpoint}/v1/projects/${encodeURIComponent(this.projectId)}/experiments`;
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        signal: controller.signal,
        redirect: 'error',
      });

      if (!res.ok) {
        this.lastSyncError = `EvalLoom sync HTTP ${res.status}`;
        return this.cachedProfile;
      }

      const raw = (await res.json()) as RawEvalLoomExperimentResponse;
      let normalized: EvaluationProfile;

      if (Array.isArray(raw.metrics)) {
        normalized = EvaluationProfileSchema.parse(raw);
      } else {
        const flattenedMetrics: ModelTaskEvaluationMetric[] = [];
        for (const exp of raw.experiments ?? []) {
          const category = exp.taskCategory ?? 'general';
          const measuredAt = exp.completedAt ?? new Date().toISOString();
          for (const row of exp.results ?? []) {
            flattenedMetrics.push({
              modelId: row.modelId,
              taskCategory: category,
              passRate: row.passRate,
              avgScore: row.avgScore,
              p95LatencyMs: row.p95LatencyMs,
              avgCostPer1kTokensUsd: row.avgCostPer1kTokensUsd,
              sampleSize: row.sampleSize,
              measuredAt,
              source: `evalloom:experiment:${exp.id}`,
            });
          }
        }
        normalized = EvaluationProfileSchema.parse({
          version: raw.version ?? `evalloom-sync-${Date.now()}`,
          generatedAt: raw.generatedAt ?? new Date().toISOString(),
          source: raw.source ?? 'evalloom',
          metrics: flattenedMetrics,
        });
      }

      this.cachedProfile = normalized;
      this.lastSyncError = undefined;
      return normalized;
    } catch (err) {
      this.lastSyncError = err instanceof Error ? err.message : 'EvalLoom sync failed';
      return this.cachedProfile;
    } finally {
      clearTimeout(timer);
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
