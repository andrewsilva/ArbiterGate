import { describe, expect, it } from 'vitest';
import { ArbiterGateApiError, ArbiterGateClient } from '../index.js';

describe('@arbitergate/sdk (ArbiterGateClient)', () => {
  it('calls simulateRouting, chatCompletions, and parses x-arbiter-* metadata headers', async () => {
    const client = new ArbiterGateClient({
      baseUrl: 'http://localhost:4000/',
      apiKey: 'ag_sdk_test',
      fetchFn: async (url, init) => {
        const u = String(url);
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ag_sdk_test');

        if (u.endsWith('/v1/routing/simulate')) {
          return new Response(
            JSON.stringify({
              ok: true,
              httpStatus: 200,
              trace: {
                decisionId: 'dec_1',
                requestId: 'req_1',
                timestamp: '2026-12-08T18:00:00.000Z',
                strategy: 'local-first',
                selected: {
                  modelId: 'ollama/qwen2.5:7b',
                  provider: 'ollama',
                  execution: 'local',
                  estimatedCostUsd: 0,
                  score: 0.99,
                },
                fallbackOrder: [],
                appliedPolicies: [],
                eliminatedCandidates: [],
                decisionLatencyMs: 0.12,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            id: 'cmpl_1',
            object: 'chat.completion',
            created: 1_700_000_000,
            model: 'ollama/qwen2.5:7b',
            choices: [
              { index: 0, message: { role: 'assistant', content: 'Hello!' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'x-arbiter-decision-id': 'dec_1',
              'x-arbiter-provider': 'ollama',
              'x-arbiter-model': 'ollama/qwen2.5:7b',
              'x-arbiter-overhead-ms': '0.18',
              'x-arbiter-upstream-ms': '42.5',
              'x-arbiter-escalated': 'false',
              'x-arbiter-cache': 'MISS',
            },
          }
        );
      },
    });

    const sim = await client.simulateRouting({
      request: { model: 'auto', messages: [{ role: 'user', content: 'Hi' }] },
      context: { strategy: 'local-first', sensitivity: 'restricted' },
    });
    expect(sim.ok).toBe(true);
    expect(sim.trace.selected?.modelId).toBe('ollama/qwen2.5:7b');

    const res = await client.chatCompletions(
      { model: 'auto', messages: [{ role: 'user', content: 'Hi' }] },
      { routing: { strategy: 'local-first', explain: true } }
    );
    expect(res.data.choices[0]?.message.content).toBe('Hello!');
    expect(res.meta.overheadMs).toBe(0.18);
    expect(res.meta.upstreamMs).toBe(42.5);
    expect(res.meta.cacheStatus).toBe('MISS');
  });

  it('streams SSE chunks and raises ArbiterGateApiError on structured gateway errors', async () => {
    const encoder = new TextEncoder();
    const client = new ArbiterGateClient({
      baseUrl: 'http://localhost:4000',
      apiKey: 'ag_sdk_test',
      fetchFn: async (url) => {
        if (String(url).endsWith('/v1/chat/completions')) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: 'c1',
                    object: 'chat.completion.chunk',
                    created: 1_700_000_000,
                    model: 'ollama/qwen2.5:7b',
                    choices: [{ index: 0, delta: { content: 'Arbiter' }, finish_reason: null }],
                  })}\n\n`
                )
              );
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: 'c1',
                    object: 'chat.completion.chunk',
                    created: 1_700_000_000,
                    model: 'ollama/qwen2.5:7b',
                    choices: [{ index: 0, delta: { content: 'Gate' }, finish_reason: 'stop' }],
                  })}\n\ndata: [DONE]\n\n`
                )
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              'content-type': 'text/event-stream',
              'x-arbiter-ttft-ms': '15.2',
            },
          });
        }
        return new Response(
          JSON.stringify({
            error: {
              message: 'Forbidden cross project',
              type: 'permission_error',
              param: 'projectId',
              code: 'cross_project_forbidden',
            },
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        );
      },
    });

    let ttft: number | undefined;
    let text = '';
    for await (const chunk of client.chatCompletionsStream(
      { model: 'auto', messages: [{ role: 'user', content: 'Stream' }] },
      {
        onMeta: (m) => {
          ttft = m.ttftMs;
        },
      }
    )) {
      text += chunk.choices[0]?.delta.content ?? '';
    }
    expect(text).toBe('ArbiterGate');
    expect(ttft).toBe(15.2);

    await expect(client.getProjectBudget('other')).rejects.toBeInstanceOf(ArbiterGateApiError);
  });

  it('supports Control Plane CRUD helpers (upsertPolicy, deletePolicy, setProjectBudget, controlCircuit)', async () => {
    const calls: string[] = [];
    const client = new ArbiterGateClient({
      baseUrl: 'http://localhost:4000',
      apiKey: 'ag_sdk_test',
      fetchFn: async (url, init) => {
        calls.push(`${init?.method ?? 'GET'} ${String(url)}`);
        if (String(url).includes('/budget')) {
          return new Response(
            JSON.stringify({ projectId: 'default', limitUsd: 50, spentUsd: 0, reservedUsd: 0, remainingUsd: 50 }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (String(url).includes('/circuits/action')) {
          return new Response(
            JSON.stringify({ ok: true, action: 'reset_all', circuits: [] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response(
          JSON.stringify({ object: 'list', data: [] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      },
    });

    await client.upsertPolicy({
      id: 'p1',
      tier: 'default_strategy',
      enabled: true,
      priority: 10,
      when: {},
      strategy: 'local-first',
    });
    await client.deletePolicy('p1');
    const budget = await client.setProjectBudget('default', { limitUsd: 50, resetSpent: true });
    const circuit = await client.controlCircuit({ action: 'reset_all' });

    expect(budget.limitUsd).toBe(50);
    expect(circuit.ok).toBe(true);
    expect(calls).toEqual([
      'POST http://localhost:4000/v1/policies',
      'DELETE http://localhost:4000/v1/policies/p1',
      'PUT http://localhost:4000/v1/projects/default/budget',
      'POST http://localhost:4000/v1/circuits/action',
    ]);
  });
});
