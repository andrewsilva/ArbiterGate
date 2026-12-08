# `@arbitergate/sdk`

Zero-dependency TypeScript client for **ArbiterGate** working identically in Node.js 22+ and modern browsers.

```ts
import { ArbiterGateClient } from '@arbitergate/sdk';

const client = new ArbiterGateClient({
  baseUrl: 'http://localhost:4000',
  apiKey: process.env.ARBITERGATE_API_KEY,
});

// 1. Dry-run deterministic routing simulation
const sim = await client.simulateRouting({
  request: { model: 'auto', messages: [{ role: 'user', content: 'Summarize contract.' }] },
  context: { strategy: 'local-first', sensitivity: 'restricted' },
});

// 2. Buffered completion with RoutingDecisionTrace + latency metadata
const { data, trace, meta } = await client.chatCompletions(
  { model: 'auto', messages: [{ role: 'user', content: 'Hello!' }] },
  { routing: { strategy: 'lowest-cost', explain: true } }
);
```
