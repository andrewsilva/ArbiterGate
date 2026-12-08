import { describe, expect, it } from 'vitest';
import {
  ChatCompletionChunkSchema,
  ChatCompletionRequestSchema,
  ChatCompletionResponseSchema,
  ModelDescriptorSchema,
  PolicyDocumentSchema,
  RoutingDecisionTraceSchema,
} from '../index.js';

describe('@arbitergate/contracts', () => {
  it('validates a standard OpenAI chat completion request with routing hints', () => {
    const parsed = ChatCompletionRequestSchema.parse({
      model: 'ollama/qwen2.5:7b',
      messages: [
        { role: 'system', content: 'You are a concise assistant.' },
        { role: 'user', content: 'Classify this ticket.' },
      ],
      temperature: 0.2,
      max_tokens: 256,
      stream: true,
      stream_options: { include_usage: true },
      x_arbiter: {
        task: 'classification',
        sensitivity: 'restricted',
        strategy: 'local-first',
        explain: true,
      },
    });

    expect(parsed.model).toBe('ollama/qwen2.5:7b');
    expect(parsed.x_arbiter?.sensitivity).toBe('restricted');
  });

  it('rejects empty messages and out-of-range temperature', () => {
    expect(() =>
      ChatCompletionRequestSchema.parse({
        model: 'deepseek/deepseek-chat',
        messages: [],
      })
    ).toThrow();

    expect(() =>
      ChatCompletionRequestSchema.parse({
        model: 'deepseek/deepseek-chat',
        messages: [{ role: 'user', content: 'hello' }],
        temperature: 3.5,
      })
    ).toThrow();
  });

  it('validates buffered completion response and SSE chunk schemas', () => {
    const response = ChatCompletionResponseSchema.parse({
      id: 'chatcmpl-123',
      object: 'chat.completion',
      created: 1733680000,
      model: 'deepseek/deepseek-chat',
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: 'Hello from ArbiterGate!',
          },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 12,
        completion_tokens: 6,
        total_tokens: 18,
      },
    });
    expect(response.choices[0]?.message.content).toBe('Hello from ArbiterGate!');

    const chunk = ChatCompletionChunkSchema.parse({
      id: 'chatcmpl-123',
      object: 'chat.completion.chunk',
      created: 1733680000,
      model: 'deepseek/deepseek-chat',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: 'Hello' },
          finish_reason: null,
        },
      ],
    });
    expect(chunk.choices[0]?.delta.content).toBe('Hello');
  });

  it('validates ModelDescriptor, PolicyDocument, and RoutingDecisionTrace', () => {
    const model = ModelDescriptorSchema.parse({
      id: 'ollama/qwen2.5:7b',
      provider: 'ollama',
      providerModelId: 'qwen2.5:7b',
      displayName: 'Qwen 2.5 7B (Local)',
      capabilities: {
        streaming: true,
        toolCalling: true,
        structuredOutput: true,
        contextWindow: 32768,
        execution: 'local',
      },
      pricing: {
        version: '2026-12',
        effectiveFrom: '2026-12-01T00:00:00.000Z',
        inputPer1MUsd: 0,
        outputPer1MUsd: 0,
      },
    });
    expect(model.capabilities.execution).toBe('local');

    const policyDoc = PolicyDocumentSchema.parse({
      version: '1.0',
      policies: [
        {
          id: 'restricted-local-only',
          tier: 'hard_constraint',
          priority: 100,
          when: { sensitivity: 'restricted' },
          require: { execution: 'local', maxCostUsd: 0.01 },
        },
        {
          id: 'triage-eval-driven',
          tier: 'soft_preference',
          priority: 50,
          when: { taskCategory: 'classification' },
          prefer: { strategy: 'evaluation_driven', minPassRate: 0.95, optimizeFor: 'cost' },
        },
        {
          id: 'default-lowest-cost',
          tier: 'default_strategy',
          strategy: 'lowest-cost',
        },
      ],
    });
    expect(policyDoc.policies).toHaveLength(3);

    const trace = RoutingDecisionTraceSchema.parse({
      decisionId: 'dec_01JXYZ',
      requestId: 'req_01JXYZ',
      timestamp: '2026-12-08T18:00:00.000Z',
      strategy: 'evaluation_driven',
      taskCategory: 'classification',
      sensitivity: 'restricted',
      selected: {
        modelId: 'ollama/qwen2.5:7b',
        provider: 'ollama',
        execution: 'local',
        estimatedCostUsd: 0.00004,
        score: 0.94,
      },
      fallbackOrder: ['ollama/llama3.2'],
      appliedPolicies: [
        { id: 'restricted-local-only', tier: 'hard_constraint', effect: 'filtered_cloud_providers' },
      ],
      eliminatedCandidates: [
        {
          modelId: 'anthropic/claude-sonnet-4-5',
          reason: 'POLICY_EXECUTION_LOCAL_REQUIRED',
          policyId: 'restricted-local-only',
        },
      ],
      evaluationProfileVersion: 'evalloom-exp-175948',
      decisionLatencyMs: 0.42,
    });
    expect(trace.selected?.execution).toBe('local');
  });
});
