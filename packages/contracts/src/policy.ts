import { z } from 'zod';
import {
  CapabilityNameSchema,
  DataSensitivitySchema,
  ExecutionTierSchema,
  ProviderTypeSchema,
  TaskCategorySchema,
} from './model.js';

export const PolicyTierSchema = z.enum(['hard_constraint', 'soft_preference', 'default_strategy']);
export type PolicyTier = z.infer<typeof PolicyTierSchema>;

export const RoutingStrategySchema = z.enum([
  'explicit',
  'priority',
  'lowest-cost',
  'lowest-latency',
  'capability-based',
  'local-first',
  'evaluation_driven',
]);
export type RoutingStrategy = z.infer<typeof RoutingStrategySchema>;

export const PolicyConditionSchema = z
  .object({
    projectId: z.string().min(1).optional(),
    environment: z.string().min(1).optional(),
    sensitivity: z.union([DataSensitivitySchema, z.array(DataSensitivitySchema).min(1)]).optional(),
    taskCategory: z.union([TaskCategorySchema, z.array(TaskCategorySchema).min(1)]).optional(),
    requiresToolCalling: z.boolean().optional(),
    requiresStructuredOutput: z.boolean().optional(),
    requiresStreaming: z.boolean().optional(),
    minContextTokens: z.number().int().positive().optional(),
  })
  .strict();
export type PolicyCondition = z.infer<typeof PolicyConditionSchema>;

export const HardConstraintRequirementSchema = z
  .object({
    execution: ExecutionTierSchema.optional(),
    allowedProviders: z.array(ProviderTypeSchema).min(1).optional(),
    blockedProviders: z.array(ProviderTypeSchema).min(1).optional(),
    allowedModels: z.array(z.string().min(1)).min(1).optional(),
    blockedModels: z.array(z.string().min(1)).min(1).optional(),
    capabilities: z.array(CapabilityNameSchema).min(1).optional(),
    maxCostUsd: z.number().nonnegative().optional(),
    maxLatencyMs: z.number().positive().optional(),
  })
  .strict();
export type HardConstraintRequirement = z.infer<typeof HardConstraintRequirementSchema>;

export const SoftPreferenceDirectiveSchema = z
  .object({
    strategy: RoutingStrategySchema.optional(),
    preferredProviders: z.array(ProviderTypeSchema).min(1).optional(),
    preferredModels: z.array(z.string().min(1)).min(1).optional(),
    minPassRate: z.number().min(0).max(1).optional(),
    minSampleSize: z.number().int().positive().optional(),
    optimizeFor: z.enum(['cost', 'latency', 'quality', 'balanced']).optional(),
    secondaryStrategy: RoutingStrategySchema.optional(),
  })
  .strict();
export type SoftPreferenceDirective = z.infer<typeof SoftPreferenceDirectiveSchema>;

const BasePolicyFields = {
  id: z.string().min(1),
  description: z.string().optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().default(0),
  when: PolicyConditionSchema.optional(),
};

export const HardConstraintPolicySchema = z.object({
  ...BasePolicyFields,
  tier: z.literal('hard_constraint'),
  require: HardConstraintRequirementSchema,
});
export type HardConstraintPolicy = z.infer<typeof HardConstraintPolicySchema>;

export const SoftPreferencePolicySchema = z.object({
  ...BasePolicyFields,
  tier: z.literal('soft_preference'),
  prefer: SoftPreferenceDirectiveSchema,
});
export type SoftPreferencePolicy = z.infer<typeof SoftPreferencePolicySchema>;

export const DefaultStrategyPolicySchema = z.object({
  ...BasePolicyFields,
  tier: z.literal('default_strategy'),
  strategy: RoutingStrategySchema,
});
export type DefaultStrategyPolicy = z.infer<typeof DefaultStrategyPolicySchema>;

export const RoutingPolicySchema = z.discriminatedUnion('tier', [
  HardConstraintPolicySchema,
  SoftPreferencePolicySchema,
  DefaultStrategyPolicySchema,
]);
export type RoutingPolicy = z.infer<typeof RoutingPolicySchema>;

export const PolicyDocumentSchema = z.object({
  version: z.string().min(1),
  policies: z.array(RoutingPolicySchema),
});
export type PolicyDocument = z.infer<typeof PolicyDocumentSchema>;
