import { z } from 'zod';
import {
  DataSensitivitySchema,
  ExecutionTierSchema,
  ProviderTypeSchema,
  TaskCategorySchema,
} from './model.js';
import { PolicyTierSchema, RoutingStrategySchema } from './policy.js';

export const EliminationReasonCodeSchema = z.enum([
  'MODEL_DISABLED',
  'CIRCUIT_OPEN',
  'POLICY_EXECUTION_LOCAL_REQUIRED',
  'POLICY_EXECUTION_CLOUD_REQUIRED',
  'POLICY_PROVIDER_NOT_ALLOWED',
  'POLICY_PROVIDER_BLOCKED',
  'POLICY_MODEL_NOT_ALLOWED',
  'POLICY_MODEL_BLOCKED',
  'POLICY_MAX_COST_EXCEEDED',
  'POLICY_MAX_LATENCY_EXCEEDED',
  'CAPABILITY_STREAMING_UNSUPPORTED',
  'CAPABILITY_TOOL_CALLING_UNSUPPORTED',
  'CAPABILITY_STRUCTURED_OUTPUT_UNSUPPORTED',
  'CAPABILITY_VISION_UNSUPPORTED',
  'CAPABILITY_CONTEXT_WINDOW_EXCEEDED',
  'EVAL_PASS_RATE_BELOW_THRESHOLD',
  'EVAL_SAMPLE_SIZE_INSUFFICIENT',
]);
export type EliminationReasonCode = z.infer<typeof EliminationReasonCodeSchema>;

export const EliminatedCandidateSchema = z.object({
  modelId: z.string().min(1),
  reason: EliminationReasonCodeSchema,
  policyId: z.string().min(1).optional(),
  detail: z.string().optional(),
});
export type EliminatedCandidate = z.infer<typeof EliminatedCandidateSchema>;

export const AppliedPolicySchema = z.object({
  id: z.string().min(1),
  tier: PolicyTierSchema,
  effect: z.string().min(1),
});
export type AppliedPolicy = z.infer<typeof AppliedPolicySchema>;

export const SelectedCandidateSchema = z.object({
  modelId: z.string().min(1),
  provider: ProviderTypeSchema,
  execution: ExecutionTierSchema,
  estimatedCostUsd: z.number().nonnegative(),
  score: z.number(),
});
export type SelectedCandidate = z.infer<typeof SelectedCandidateSchema>;

export const RoutingDecisionTraceSchema = z.object({
  decisionId: z.string().min(1),
  requestId: z.string().min(1),
  timestamp: z.iso.datetime(),
  strategy: RoutingStrategySchema,
  taskCategory: TaskCategorySchema.optional(),
  sensitivity: DataSensitivitySchema.optional(),
  selected: SelectedCandidateSchema.nullable(),
  fallbackOrder: z.array(z.string().min(1)),
  appliedPolicies: z.array(AppliedPolicySchema),
  eliminatedCandidates: z.array(EliminatedCandidateSchema),
  evaluationProfileVersion: z.string().min(1).optional(),
  fallbackReason: z.string().min(1).optional(),
  decisionLatencyMs: z.number().nonnegative(),
});
export type RoutingDecisionTrace = z.infer<typeof RoutingDecisionTraceSchema>;

export const ModelTaskEvaluationMetricSchema = z.object({
  modelId: z.string().min(1),
  taskCategory: TaskCategorySchema,
  passRate: z.number().min(0).max(1),
  avgScore: z.number().min(0).max(1),
  p95LatencyMs: z.number().nonnegative(),
  avgCostPer1kTokensUsd: z.number().nonnegative(),
  sampleSize: z.number().int().nonnegative(),
  measuredAt: z.iso.datetime(),
  source: z.string().min(1),
});
export type ModelTaskEvaluationMetric = z.infer<typeof ModelTaskEvaluationMetricSchema>;

export const EvaluationProfileSchema = z.object({
  version: z.string().min(1),
  generatedAt: z.iso.datetime(),
  source: z.string().min(1),
  metrics: z.array(ModelTaskEvaluationMetricSchema),
});
export type EvaluationProfile = z.infer<typeof EvaluationProfileSchema>;
