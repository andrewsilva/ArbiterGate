import type {
  AppliedPolicy,
  EliminatedCandidate,
  ModelCapabilities,
  ModelPricing,
  RoutingDecisionTrace,
  RoutingPolicy,
} from '@arbitergate/contracts';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const projects = pgTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  environment: text('environment').notNull().default('production'),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const apiKeys = pgTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    keyPrefix: text('key_prefix').notNull(),
    /** Hex-encoded SHA-256 hash of the raw API key (never store raw secrets). */
    keyHash: text('key_hash').notNull(),
    scopes: jsonb('scopes').$type<string[]>().notNull().default(['inference:write', 'models:read']),
    rateLimitRpm: integer('rate_limit_rpm').notNull().default(60),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('api_keys_key_hash_uq').on(table.keyHash),
    index('api_keys_project_id_idx').on(table.projectId),
  ]
);

export const models = pgTable('models', {
  id: text('id').primaryKey(),
  provider: text('provider').notNull(),
  providerModelId: text('provider_model_id').notNull(),
  displayName: text('display_name').notNull(),
  capabilities: jsonb('capabilities').$type<ModelCapabilities>().notNull(),
  pricing: jsonb('pricing').$type<ModelPricing>().notNull(),
  enabled: boolean('enabled').notNull().default(true),
  priority: integer('priority').notNull().default(0),
  tags: jsonb('tags').$type<string[]>().notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const policies = pgTable(
  'policies',
  {
    id: text('id').primaryKey(),
    /** Null means global policy applied across all projects. */
    projectId: text('project_id').references(() => projects.id, { onDelete: 'cascade' }),
    tier: text('tier').notNull(),
    priority: integer('priority').notNull().default(0),
    enabled: boolean('enabled').notNull().default(true),
    definition: jsonb('definition').$type<RoutingPolicy>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('policies_project_id_idx').on(table.projectId)]
);

/**
 * Metadata-only usage accounting (Threat Model §3: raw prompts/completions are NEVER persisted).
 */
export const usageRecords = pgTable(
  'usage_records',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    apiKeyId: text('api_key_id'),
    requestId: text('request_id').notNull(),
    decisionId: text('decision_id'),
    modelId: text('model_id').notNull(),
    provider: text('provider').notNull(),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    totalTokens: integer('total_tokens').notNull().default(0),
    costUsd: doublePrecision('cost_usd').notNull().default(0),
    gatewayOverheadMs: doublePrecision('gateway_overhead_ms').notNull().default(0),
    upstreamLatencyMs: doublePrecision('upstream_latency_ms').notNull().default(0),
    status: text('status').notNull(),
    errorCode: text('error_code'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('usage_records_project_created_idx').on(table.projectId, table.createdAt),
    index('usage_records_request_id_idx').on(table.requestId),
  ]
);

export const routingDecisions = pgTable(
  'routing_decisions',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    requestId: text('request_id').notNull(),
    strategy: text('strategy').notNull(),
    selectedModelId: text('selected_model_id'),
    fallbackOrder: jsonb('fallback_order').$type<string[]>().notNull().default([]),
    appliedPolicies: jsonb('applied_policies').$type<AppliedPolicy[]>().notNull().default([]),
    eliminatedCandidates: jsonb('eliminated_candidates')
      .$type<EliminatedCandidate[]>()
      .notNull()
      .default([]),
    decisionLatencyMs: doublePrecision('decision_latency_ms').notNull().default(0),
    trace: jsonb('trace').$type<RoutingDecisionTrace>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('routing_decisions_project_created_idx').on(table.projectId, table.createdAt),
    index('routing_decisions_request_id_idx').on(table.requestId),
  ]
);

export const budgets = pgTable(
  'budgets',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    period: text('period').notNull().default('monthly'),
    limitUsd: doublePrecision('limit_usd').notNull(),
    spentUsd: doublePrecision('spent_usd').notNull().default(0),
    reservedUsd: doublePrecision('reserved_usd').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex('budgets_project_period_uq').on(table.projectId, table.period)]
);

export const budgetReservations = pgTable(
  'budget_reservations',
  {
    reservationId: text('reservation_id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    amountUsd: doublePrecision('amount_usd').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('budget_reservations_project_idx').on(table.projectId),
    index('budget_reservations_expires_idx').on(table.expiresAt),
  ]
);

export const schema = {
  projects,
  apiKeys,
  models,
  policies,
  usageRecords,
  routingDecisions,
  budgets,
  budgetReservations,
};
