/**
 * Basic OpenAI-compatible client pointing at ArbiterGate.
 * Run with: pnpm exec tsx examples/basic-client/index.ts
 */
const baseUrl = (process.env['ARBITERGATE_URL'] ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const apiKey = process.env['ARBITERGATE_API_KEY'] ?? 'ag_dev_replace_me';
const model = process.env['ARBITERGATE_MODEL'] ?? 'auto';

async function main(): Promise<void> {
  console.log(`Connecting to ArbiterGate at ${baseUrl}...`);

  const modelsRes = await fetch(`${baseUrl}/v1/models`, {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  if (!modelsRes.ok) {
    throw new Error(`GET /v1/models failed (${modelsRes.status}): ${await modelsRes.text()}`);
  }
  const modelsJson = (await modelsRes.json()) as { data: Array<{ id: string; owned_by: string }> };
  console.log(
    'Available models:',
    modelsJson.data.map((m) => `${m.id} (${m.owned_by})`).join(', ')
  );

  // Dry-run routing simulation first (zero inference cost)
  const simRes = await fetch(`${baseUrl}/v1/routing/simulate`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      request: {
        model,
        messages: [{ role: 'user', content: 'Say hello in one sentence.' }],
      },
      context: {
        strategy: 'local-first',
        sensitivity: 'internal',
      },
    }),
  });
  console.log('Dry-run RoutingDecisionTrace:', JSON.stringify(await simRes.json(), null, 2));
}

void main();
