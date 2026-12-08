import { z } from 'zod';
import { RoutingDecisionTraceSchema } from './decision-trace.js';
import { DataSensitivitySchema, TaskCategorySchema } from './model.js';
import { RoutingStrategySchema } from './policy.js';

export const TextContentPartSchema = z.object({
  type: z.literal('text'),
  text: z.string(),
});

export const ImageUrlContentPartSchema = z.object({
  type: z.literal('image_url'),
  image_url: z.object({
    url: z.string().min(1),
    detail: z.enum(['auto', 'low', 'high']).optional(),
  }),
});

export const MessageContentPartSchema = z.discriminatedUnion('type', [
  TextContentPartSchema,
  ImageUrlContentPartSchema,
]);
export type MessageContentPart = z.infer<typeof MessageContentPartSchema>;

export const MessageContentSchema = z.union([z.string(), z.array(MessageContentPartSchema).min(1)]);
export type MessageContent = z.infer<typeof MessageContentSchema>;

export const ToolCallFunctionSchema = z.object({
  name: z.string().min(1),
  arguments: z.string(),
});

export const ToolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function'),
  function: ToolCallFunctionSchema,
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const SystemMessageSchema = z.object({
  role: z.enum(['system', 'developer']),
  content: MessageContentSchema,
  name: z.string().min(1).optional(),
});

export const UserMessageSchema = z.object({
  role: z.literal('user'),
  content: MessageContentSchema,
  name: z.string().min(1).optional(),
});

export const AssistantMessageSchema = z.object({
  role: z.literal('assistant'),
  content: z.union([MessageContentSchema, z.null()]).optional(),
  name: z.string().min(1).optional(),
  tool_calls: z.array(ToolCallSchema).optional(),
});

export const ToolMessageSchema = z.object({
  role: z.literal('tool'),
  content: z.union([z.string(), z.array(TextContentPartSchema).min(1)]),
  tool_call_id: z.string().min(1),
  name: z.string().min(1).optional(),
});

export const ChatMessageSchema = z.union([
  SystemMessageSchema,
  UserMessageSchema,
  AssistantMessageSchema,
  ToolMessageSchema,
]);
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ToolDefinitionSchema = z.object({
  type: z.literal('function'),
  function: z.object({
    name: z.string().min(1),
    description: z.string().optional(),
    parameters: z.record(z.string(), z.unknown()).optional(),
    strict: z.boolean().optional(),
  }),
});
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

export const ToolChoiceSchema = z.union([
  z.enum(['none', 'auto', 'required']),
  z.object({
    type: z.literal('function'),
    function: z.object({
      name: z.string().min(1),
    }),
  }),
]);
export type ToolChoice = z.infer<typeof ToolChoiceSchema>;

export const ResponseFormatSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text') }),
  z.object({ type: z.literal('json_object') }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.object({
      name: z.string().min(1),
      description: z.string().optional(),
      schema: z.record(z.string(), z.unknown()),
      strict: z.boolean().optional(),
    }),
  }),
]);
export type ResponseFormat = z.infer<typeof ResponseFormatSchema>;

export const StreamOptionsSchema = z.object({
  include_usage: z.boolean().optional(),
});

export const ArbiterRoutingHintsSchema = z.object({
  task: TaskCategorySchema.optional(),
  sensitivity: DataSensitivitySchema.optional(),
  strategy: RoutingStrategySchema.optional(),
  explain: z.boolean().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  maxLatencyMs: z.number().positive().optional(),
  providerOptions: z.record(z.string(), z.unknown()).optional(),
});
export type ArbiterRoutingHints = z.infer<typeof ArbiterRoutingHintsSchema>;

export const ChatCompletionRequestSchema = z.object({
  model: z.string().min(1),
  messages: z.array(ChatMessageSchema).min(1),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  n: z.number().int().min(1).max(1).optional(),
  stream: z.boolean().optional(),
  stream_options: StreamOptionsSchema.optional(),
  stop: z.union([z.string(), z.array(z.string()).min(1).max(4)]).optional(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  presence_penalty: z.number().min(-2).max(2).optional(),
  frequency_penalty: z.number().min(-2).max(2).optional(),
  seed: z.number().int().optional(),
  user: z.string().optional(),
  tools: z.array(ToolDefinitionSchema).optional(),
  tool_choice: ToolChoiceSchema.optional(),
  response_format: ResponseFormatSchema.optional(),
  x_arbiter: ArbiterRoutingHintsSchema.optional(),
});
export type ChatCompletionRequest = z.infer<typeof ChatCompletionRequestSchema>;

export const FinishReasonSchema = z.enum(['stop', 'length', 'tool_calls', 'content_filter']);
export type FinishReason = z.infer<typeof FinishReasonSchema>;

export const TokenUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
  total_tokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const ChatCompletionChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  message: z.object({
    role: z.literal('assistant'),
    content: z.string().nullable(),
    tool_calls: z.array(ToolCallSchema).optional(),
  }),
  finish_reason: FinishReasonSchema.nullable(),
  logprobs: z.null().optional(),
});
export type ChatCompletionChoice = z.infer<typeof ChatCompletionChoiceSchema>;

export const ChatCompletionResponseSchema = z.object({
  id: z.string().min(1),
  object: z.literal('chat.completion'),
  created: z.number().int().nonnegative(),
  model: z.string().min(1),
  choices: z.array(ChatCompletionChoiceSchema).min(1),
  usage: TokenUsageSchema.optional(),
  system_fingerprint: z.string().optional(),
  x_arbiter: RoutingDecisionTraceSchema.optional(),
});
export type ChatCompletionResponse = z.infer<typeof ChatCompletionResponseSchema>;

export const ToolCallDeltaSchema = z.object({
  index: z.number().int().nonnegative(),
  id: z.string().min(1).optional(),
  type: z.literal('function').optional(),
  function: z
    .object({
      name: z.string().optional(),
      arguments: z.string().optional(),
    })
    .optional(),
});
export type ToolCallDelta = z.infer<typeof ToolCallDeltaSchema>;

export const ChatCompletionChunkDeltaSchema = z.object({
  role: z.literal('assistant').optional(),
  content: z.string().nullable().optional(),
  tool_calls: z.array(ToolCallDeltaSchema).optional(),
});
export type ChatCompletionChunkDelta = z.infer<typeof ChatCompletionChunkDeltaSchema>;

export const ChatCompletionChunkChoiceSchema = z.object({
  index: z.number().int().nonnegative(),
  delta: ChatCompletionChunkDeltaSchema,
  finish_reason: FinishReasonSchema.nullable(),
  logprobs: z.null().optional(),
});
export type ChatCompletionChunkChoice = z.infer<typeof ChatCompletionChunkChoiceSchema>;

export const ChatCompletionChunkSchema = z.object({
  id: z.string().min(1),
  object: z.literal('chat.completion.chunk'),
  created: z.number().int().nonnegative(),
  model: z.string().min(1),
  choices: z.array(ChatCompletionChunkChoiceSchema),
  usage: TokenUsageSchema.nullable().optional(),
  system_fingerprint: z.string().optional(),
});
export type ChatCompletionChunk = z.infer<typeof ChatCompletionChunkSchema>;

export const ModelCardSchema = z.object({
  id: z.string().min(1),
  object: z.literal('model'),
  created: z.number().int().nonnegative(),
  owned_by: z.string().min(1),
  x_arbiter: z
    .object({
      provider: z.string().min(1),
      providerModelId: z.string().min(1),
      execution: z.enum(['local', 'cloud']),
      streaming: z.boolean(),
      toolCalling: z.boolean(),
      structuredOutput: z.boolean(),
      contextWindow: z.number().int().positive(),
    })
    .optional(),
});
export type ModelCard = z.infer<typeof ModelCardSchema>;

export const ModelsListResponseSchema = z.object({
  object: z.literal('list'),
  data: z.array(ModelCardSchema),
});
export type ModelsListResponse = z.infer<typeof ModelsListResponseSchema>;

export const OpenAIErrorBodySchema = z.object({
  message: z.string(),
  type: z.string(),
  param: z.string().nullable(),
  code: z.string().nullable(),
});

export const OpenAIErrorResponseSchema = z.object({
  error: OpenAIErrorBodySchema,
});
export type OpenAIErrorResponse = z.infer<typeof OpenAIErrorResponseSchema>;

export const ArbiterHeadersSchema = z.object({
  'x-arbiter-task': TaskCategorySchema.optional(),
  'x-arbiter-sensitivity': DataSensitivitySchema.optional(),
  'x-arbiter-strategy': RoutingStrategySchema.optional(),
  'x-arbiter-explain': z.enum(['true', 'false']).optional(),
});
export type ArbiterHeaders = z.infer<typeof ArbiterHeadersSchema>;
