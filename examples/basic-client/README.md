# Basic Client Example

Connects to a running **ArbiterGate** gateway using standard `fetch` (OpenAI Chat Completions wire format) with zero vendor SDK lock-in.

## Run

```bash
# 1. Start the gateway in another terminal
pnpm dev

# 2. Run the client (uses ARBITERGATE_URL and ARBITERGATE_API_KEY env vars)
pnpm exec tsx examples/basic-client/index.ts
```
