import { z } from 'zod';

export const ProviderTypeSchema = z.enum([
  'openai',
  'openai-compatible',
  'deepseek',
  'anthropic',
  'gemini',
  'ollama',
]);
export type ProviderType = z.infer<typeof ProviderTypeSchema>;

export const ExecutionTierSchema = z.enum(['local', 'cloud']);
export type ExecutionTier = z.infer<typeof ExecutionTierSchema>;

export const DataSensitivitySchema = z.enum(['public', 'internal', 'confidential', 'restricted']);
export type DataSensitivity = z.infer<typeof DataSensitivitySchema>;

export const TaskCategorySchema = z.enum([
  'classification',
  'extraction',
  'summarization',
  'coding',
  'reasoning',
  'tool_calling',
  'creative',
  'general',
]);
export type TaskCategory = z.infer<typeof TaskCategorySchema>;

export const CapabilityNameSchema = z.enum([
  'streaming',
  'tool_calling',
  'structured_output',
  'vision',
  'reasoning',
]);
export type CapabilityName = z.infer<typeof CapabilityNameSchema>;

export const ModelCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  toolCalling: z.boolean(),
  structuredOutput: z.boolean(),
  vision: z.boolean().default(false),
  reasoning: z.boolean().default(false),
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().optional(),
  execution: ExecutionTierSchema,
});
export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;

export const ModelPricingSchema = z.object({
  version: z.string().min(1),
  effectiveFrom: z.iso.datetime(),
  inputPer1MUsd: z.number().nonnegative(),
  outputPer1MUsd: z.number().nonnegative(),
  currency: z.literal('USD').default('USD'),
});
export type ModelPricing = z.infer<typeof ModelPricingSchema>;

export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  provider: ProviderTypeSchema,
  providerModelId: z.string().min(1),
  displayName: z.string().min(1),
  capabilities: ModelCapabilitiesSchema,
  pricing: ModelPricingSchema,
  enabled: z.boolean().default(true),
  priority: z.number().int().default(0),
  tags: z.array(z.string().min(1)).default([]),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;
