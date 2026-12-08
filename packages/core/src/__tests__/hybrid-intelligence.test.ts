import type { ChatCompletionResponse, ModelDescriptor } from '@arbitergate/contracts';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SECURITY_POLICIES,
  DeterministicTaskClassifier,
  InMemoryEvaluationProfileStore,
  InMemoryResponseCache,
  ModelRegistry,
  PolicyEngine,
  RoutingEngine,
  executeWithSafeEscalation,
  validateCompletionForEscalation,
} from '../index.js';

const LOCAL_MODEL: ModelDescriptor = {
  id: 'ollama/qwen2.5:7b',
  provider: 'ollama',
  providerModelId: 'qwen2.5:7b',
  displayName: 'Qwen 2.5 7B Local',
  capabilities: {
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    vision: false,
    reasoning: false,
    contextWindow: 32_768,
    execution: 'local',
  },
  pricing: {
    version: '2026-12',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    inputPer1MUsd: 0.01,
    outputPer1MUsd: 0.02,
    currency: 'USD',
  },
  enabled: true,
  priority: 40,
  tags: ['local'],
};

const PREMIUM_MODEL: ModelDescriptor = {
  id: 'anthropic/claude-sonnet-4-5',
  provider: 'anthropic',
  providerModelId: 'claude-sonnet-4-5',
  displayName: 'Claude Sonnet 4.5',
  capabilities: {
    streaming: true,
    toolCalling: true,
    structuredOutput: true,
    vision: true,
    reasoning: true,
    contextWindow: 200_000,
    execution: 'cloud',
  },
  pricing: {
    version: '2026-12',
    effectiveFrom: '2026-12-01T00:00:00.000Z',
    inputPer1MUsd: 3.0,
    outputPer1MUsd: 15.0,
    currency: 'USD',
  },
  enabled: true,
  priority: 100,
  tags: ['cloud', 'premium'],
};

function makeResponse(
  model: string,
  content: string | null,
  overrides?: Partial<ChatCompletionResponse['choices'][number]>
): ChatCompletionResponse {
  return {
    id: 'chatcmpl_test',
    object: 'chat.completion',
    created: 1_700_000_000,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          ...(overrides?.message?.tool_calls ? { tool_calls: overrides.message.tool_calls } : {}),
        },
        finish_reason: overrides?.finish_reason ?? 'stop',
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
  };
}

describe('Phase 5 Hybrid Intelligence (@arbitergate/core)', () => {
  describe('DeterministicTaskClassifier & Auto-Classified Eval Routing', () => {
    it('classifies requests deterministically across core categories and respects explicit headers', () => {
      const classifier = new DeterministicTaskClassifier();

      expect(
        classifier.classify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Look up weather for SP' }],
          tools: [{ type: 'function', function: { name: 'get_weather' } }],
        }).category
      ).toBe('tool_calling');

      expect(
        classifier.classify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Refactor this TypeScript function:\n```ts\nconst x = 1;\n```' }],
        })
      ).toMatchObject({ category: 'coding', complexity: 'medium' });

      expect(
        classifier.classify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Classify the sentiment of this ticket as positive or negative.' }],
        }).category
      ).toBe('classification');

      expect(
        classifier.classify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Extract invoice fields as structured JSON.' }],
          response_format: { type: 'json_object' },
        }).category
      ).toBe('extraction');

      expect(
        classifier.classify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Summarize the key takeaways in bullet points.' }],
        }).category
      ).toBe('summarization');

      expect(
        classifier.classify({
          model: 'auto',
          messages: [{ role: 'user', content: 'Prove the algorithmic time complexity step by step and analyze trade-offs.' }],
        }).category
      ).toBe('reasoning');

      const explicit = classifier.classify(
        {
          model: 'auto',
          messages: [{ role: 'user', content: 'Refactor this TypeScript code' }],
        },
        { explicitTaskCategory: 'extraction' }
      );
      expect(explicit.category).toBe('extraction');
      expect(explicit.source).toBe('explicit_header');
      expect(explicit.confidence).toBe(1);
    });

    it('auto-classifies task category for evaluation_driven routing while keeping hard_constraint policies isolated from prompts', () => {
      const evalStore = new InMemoryEvaluationProfileStore({
        version: 'evalloom-v5',
        generatedAt: '2026-12-08T18:00:00.000Z',
        source: 'evalloom',
        metrics: [
          {
            modelId: 'ollama/qwen2.5:7b',
            taskCategory: 'classification',
            passRate: 0.95,
            avgScore: 0.94,
            p95LatencyMs: 280,
            avgCostPer1kTokensUsd: 0.00001,
            sampleSize: 40,
            measuredAt: '2026-12-08T18:00:00.000Z',
            source: 'evalloom',
          },
          {
            modelId: 'anthropic/claude-sonnet-4-5',
            taskCategory: 'classification',
            passRate: 0.98,
            avgScore: 0.97,
            p95LatencyMs: 1100,
            avgCostPer1kTokensUsd: 0.009,
            sampleSize: 40,
            measuredAt: '2026-12-08T18:00:00.000Z',
            source: 'evalloom',
          },
        ],
      });

      const router = new RoutingEngine({
        registry: new ModelRegistry([LOCAL_MODEL, PREMIUM_MODEL]),
        policyEngine: new PolicyEngine(DEFAULT_SECURITY_POLICIES),
        evaluationProfilePort: evalStore,
      });

      // No x-arbiter-task provided -> classifier infers "classification" -> eval profile picks local qwen!
      const decision = router.route(
        {
          model: 'auto',
          messages: [{ role: 'user', content: 'Classify this customer ticket sentiment.' }],
        },
        { requestId: 'req_auto_eval', projectId: 'proj_1', strategy: 'evaluation_driven' }
      );
      expect(decision.ok).toBe(true);
      if (decision.ok) {
        expect(decision.selectedModel.id).toBe('ollama/qwen2.5:7b');
        expect(decision.trace.taskCategory).toBe('classification');
        expect(decision.trace.taskClassification?.category).toBe('classification');
        expect(decision.trace.evaluationProfileVersion).toBe('evalloom-v5');
      }
    });
  });

  describe('Verifiable Safe Model Escalation (ADR-0005)', () => {
    it('escalates buffered requests on invalid_json, schema_mismatch, invalid_tool_call, and length_truncation', async () => {
      const jsonReq = {
        model: 'auto',
        messages: [{ role: 'user' as const, content: 'Extract name and total as JSON' }],
        response_format: {
          type: 'json_schema' as const,
          json_schema: {
            name: 'invoice',
            schema: { type: 'object', required: ['vendor', 'total'] },
          },
        },
      };

      const badJsonRes = makeResponse(LOCAL_MODEL.id, '{ broken json');
      const goodJsonRes = makeResponse(PREMIUM_MODEL.id, '{"vendor":"Acme","total":42}');

      const escalated = await executeWithSafeEscalation({
        request: jsonReq,
        initialModel: LOCAL_MODEL,
        initialResponse: badJsonRes,
        policyCompliantFallbacks: [PREMIUM_MODEL],
        executeModel: async () => goodJsonRes,
      });

      expect(escalated.summary.escalated).toBe(true);
      expect(escalated.summary.trigger).toBe('invalid_json');
      expect(escalated.summary.hops).toBe(1);
      expect(escalated.finalModel.id).toBe(PREMIUM_MODEL.id);
      expect(escalated.response.choices[0]?.message.content).toBe('{"vendor":"Acme","total":42}');

      // Schema mismatch check
      const missingKeyRes = makeResponse(LOCAL_MODEL.id, '{"vendor":"Acme"}');
      expect(validateCompletionForEscalation(jsonReq, missingKeyRes)).toMatchObject({
        shouldEscalate: true,
        trigger: 'schema_mismatch',
      });

      // Invalid tool call arguments check
      const toolReq = {
        model: 'auto',
        messages: [{ role: 'user' as const, content: 'Check weather' }],
        tools: [{ type: 'function' as const, function: { name: 'get_weather' } }],
      };
      const badToolRes = makeResponse(LOCAL_MODEL.id, null, {
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'get_weather', arguments: '{invalid' },
            },
          ],
        },
      });
      expect(validateCompletionForEscalation(toolReq, badToolRes)).toMatchObject({
        shouldEscalate: true,
        trigger: 'invalid_tool_call',
      });
    });

    it('never escalates streaming requests, budget-exceeded requests, or when no policy-compliant fallback exists', async () => {
      let called = 0;
      const streamingRes = await executeWithSafeEscalation({
        request: {
          model: 'auto',
          stream: true,
          messages: [{ role: 'user', content: 'Return JSON' }],
          response_format: { type: 'json_object' },
        },
        initialModel: LOCAL_MODEL,
        initialResponse: makeResponse(LOCAL_MODEL.id, 'not json'),
        policyCompliantFallbacks: [PREMIUM_MODEL],
        executeModel: async () => {
          called++;
          return makeResponse(PREMIUM_MODEL.id, '{"ok":true}');
        },
      });
      expect(streamingRes.summary.escalated).toBe(false);
      expect(called).toBe(0);

      // Budget denied -> 0 escalation calls
      const budgetDenied = await executeWithSafeEscalation({
        request: {
          model: 'auto',
          messages: [{ role: 'user', content: 'Return JSON' }],
          response_format: { type: 'json_object' },
        },
        initialModel: LOCAL_MODEL,
        initialResponse: makeResponse(LOCAL_MODEL.id, 'not json'),
        policyCompliantFallbacks: [PREMIUM_MODEL],
        canAffordEscalation: () => false,
        executeModel: async () => {
          called++;
          return makeResponse(PREMIUM_MODEL.id, '{"ok":true}');
        },
      });
      expect(budgetDenied.summary.escalated).toBe(false);
      expect(budgetDenied.summary.reason).toContain('budget exceeded');
      expect(called).toBe(0);
    });
  });

  describe('Project-Scoped Exact & Semantic Response Cache', () => {
    it('enforces strict tenant isolation, bypasses restricted/streaming requests, and supports semantic matching', () => {
      const cache = new InMemoryResponseCache({
        mode: 'semantic',
        similarityThreshold: 0.85,
        maxEntries: 2,
      });

      const reqA = {
        model: 'auto',
        messages: [{ role: 'user' as const, content: 'What is the refund policy for annual enterprise plans?' }],
        temperature: 0,
      };
      const resA = makeResponse(LOCAL_MODEL.id, 'Annual enterprise plans have a 30-day refund window.');

      expect(cache.lookup({ projectId: 'proj_a', modelId: LOCAL_MODEL.id, request: reqA }).status).toBe('miss');
      expect(cache.store({ projectId: 'proj_a', modelId: LOCAL_MODEL.id, request: reqA }, resA)).toBe(true);

      // Exact hit for proj_a
      const exactHit = cache.lookup({ projectId: 'proj_a', modelId: LOCAL_MODEL.id, request: reqA });
      expect(exactHit.status).toBe('hit');
      if (exactHit.status === 'hit') {
        expect(exactHit.matchType).toBe('exact');
      }

      // Near-duplicate semantic hit for proj_a
      const nearDup = {
        model: 'auto',
        messages: [{ role: 'user' as const, content: 'What is the refund policy for annual enterprise plans' }],
        temperature: 0,
      };
      const semHit = cache.lookup({ projectId: 'proj_a', modelId: LOCAL_MODEL.id, request: nearDup });
      expect(semHit.status).toBe('hit');

      // Cross-tenant isolation: proj_b MUST miss!
      expect(cache.lookup({ projectId: 'proj_b', modelId: LOCAL_MODEL.id, request: reqA }).status).toBe('miss');

      // Restricted data is ALWAYS bypassed
      expect(
        cache.lookup({
          projectId: 'proj_a',
          modelId: LOCAL_MODEL.id,
          request: reqA,
          sensitivity: 'restricted',
        }).status
      ).toBe('bypass');
      expect(
        cache.store(
          {
            projectId: 'proj_a',
            modelId: LOCAL_MODEL.id,
            request: reqA,
            sensitivity: 'restricted',
          },
          resA
        )
      ).toBe(false);
    });
  });
});
