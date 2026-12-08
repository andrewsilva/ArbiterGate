import type { RoutingDecisionTrace } from '@arbitergate/contracts';
import { and, desc, eq } from 'drizzle-orm';
import type { ArbiterDatabase } from './client.js';
import { routingDecisions, usageRecords } from './schema.js';

export interface UsageRecordInsert {
  id: string;
  projectId: string;
  apiKeyId?: string;
  requestId: string;
  decisionId?: string;
  modelId: string;
  provider: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  gatewayOverheadMs: number;
  upstreamLatencyMs: number;
  status: 'ok' | 'error';
  errorCode?: string;
}

/**
 * Project-scoped audit & usage repository (Threat Model T-07: every query filters by projectId).
 */
export class RoutingAuditRepository {
  constructor(private readonly db: ArbiterDatabase) {}

  async recordDecision(projectId: string, trace: RoutingDecisionTrace): Promise<void> {
    await this.db.insert(routingDecisions).values({
      id: trace.decisionId,
      projectId,
      requestId: trace.requestId,
      strategy: trace.strategy,
      selectedModelId: trace.selected?.modelId ?? null,
      fallbackOrder: trace.fallbackOrder,
      appliedPolicies: trace.appliedPolicies,
      eliminatedCandidates: trace.eliminatedCandidates,
      decisionLatencyMs: trace.decisionLatencyMs,
      trace,
    });
  }

  async getDecisionById(
    projectId: string,
    decisionId: string
  ): Promise<RoutingDecisionTrace | undefined> {
    const rows = await this.db
      .select({ trace: routingDecisions.trace })
      .from(routingDecisions)
      .where(and(eq(routingDecisions.projectId, projectId), eq(routingDecisions.id, decisionId)))
      .limit(1);
    return rows[0]?.trace;
  }

  async listRecentDecisions(projectId: string, limit = 50): Promise<RoutingDecisionTrace[]> {
    const rows = await this.db
      .select({ trace: routingDecisions.trace })
      .from(routingDecisions)
      .where(eq(routingDecisions.projectId, projectId))
      .orderBy(desc(routingDecisions.createdAt))
      .limit(Math.min(200, Math.max(1, limit)));
    return rows.map((r) => r.trace);
  }

  async recordUsage(entry: UsageRecordInsert): Promise<void> {
    await this.db.insert(usageRecords).values({
      id: entry.id,
      projectId: entry.projectId,
      apiKeyId: entry.apiKeyId ?? null,
      requestId: entry.requestId,
      decisionId: entry.decisionId ?? null,
      modelId: entry.modelId,
      provider: entry.provider,
      promptTokens: entry.promptTokens,
      completionTokens: entry.completionTokens,
      totalTokens: entry.totalTokens,
      costUsd: entry.costUsd,
      gatewayOverheadMs: entry.gatewayOverheadMs,
      upstreamLatencyMs: entry.upstreamLatencyMs,
      status: entry.status,
      errorCode: entry.errorCode ?? null,
    });
  }
}
