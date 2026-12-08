import { z } from 'zod';
import { ChatCompletionRequestSchema } from './chat-completions.js';
import { RoutingDecisionTraceSchema } from './decision-trace.js';
import { DataSensitivitySchema, TaskCategorySchema } from './model.js';
import { RoutingStrategySchema } from './policy.js';

export const RoutingSimulateRequestSchema = z.object({
  request: ChatCompletionRequestSchema,
  context: z
    .object({
      environment: z.string().min(1).optional(),
      sensitivity: DataSensitivitySchema.optional(),
      taskCategory: TaskCategorySchema.optional(),
      strategy: RoutingStrategySchema.optional(),
      maxCostUsd: z.number().nonnegative().optional(),
      maxLatencyMs: z.number().positive().optional(),
      unavailableModels: z.array(z.string().min(1)).optional(),
    })
    .optional(),
});
export type RoutingSimulateRequest = z.infer<typeof RoutingSimulateRequestSchema>;

export const RoutingSimulateResponseSchema = z.object({
  ok: z.boolean(),
  httpStatus: z.number().int(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
  trace: RoutingDecisionTraceSchema,
});
export type RoutingSimulateResponse = z.infer<typeof RoutingSimulateResponseSchema>;
