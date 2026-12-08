# ADR-0004: OpenAI-Compatible Inference Contract, Provider Abstraction & Streaming Safety

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

Consumer applications and agent frameworks overwhelmingly speak the OpenAI Chat Completions wire format (`POST /v1/chat/completions`, `GET /v1/models`). However, reducing every provider to the lowest common denominator loses valuable features (e.g., Anthropic system blocks, reasoning tokens, provider-specific extensions), while naive fallback during streaming corrupts client output.

## Decision

1. **Documented OpenAI-Compatible Subset First:**
   - Implement `POST /v1/chat/completions` (buffered + SSE `stream: true`) and `GET /v1/models` with explicit documentation of every supported and unsupported field. Never advertise "100% OpenAI compatibility" for unimplemented parameters.
   - Support optional ArbiterGate routing hints via clean HTTP headers (`x-arbiter-task`, `x-arbiter-sensitivity`, `x-arbiter-strategy`, `x-arbiter-explain: true`) or typed `x_arbiter` extension metadata so standard OpenAI clients work without modification.
2. **Typed Provider Adapters (`@arbitergate/providers`):**
   - Each adapter declares explicit `ModelCapabilities` (`streaming`, `toolCalling`, `structuredOutput`, `contextWindow`, `execution: 'local' | 'cloud'`) and normalizes requests, responses, usage, SSE chunks, and errors (`rate_limit`, `timeout`, `upstream_5xx`, `auth_error`, `invalid_request`).
   - MVP (`v0.1.0`) validates end-to-end buffered + SSE streaming across **at least 1 cloud provider (Anthropic + OpenAI-compatible/DeepSeek)** and **Ollama (local)**.
   - Provider-specific parameters are passed through a typed `providerOptions` escape hatch rather than silently dropped.
3. **Strict Streaming Safety Rules:**
   - `AbortSignal` from client disconnect or global deadline propagates directly to the upstream `fetch`.
   - **Pre-first-chunk failure:** Policy-safe fallback is allowed if upstream fails before any chunk is flushed to the client.
   - **Post-first-chunk failure:** Fallback and model escalation are strictly forbidden; the gateway emits a normalized SSE error event and closes the stream cleanly to guarantee zero duplicated or stitched outputs.

## Consequences

- Existing OpenAI SDK users can switch `baseURL` + `apiKey` to ArbiterGate in two lines of code.
- Streaming clients receive deterministic, corruption-free semantics under upstream failure.
