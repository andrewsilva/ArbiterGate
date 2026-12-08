# Contributing to ArbiterGate

Thank you for considering contributing to **ArbiterGate**.

## Engineering Standards

- **Strict TypeScript:** `strict: true`, no `any`, explicit Zod 4 runtime validation at boundaries.
- **Clean Architecture:** Domain logic in `@arbitergate/core` must remain zero-infrastructure (no HTTP, SQL, Valkey, or vendor SDK imports). Module boundaries are statically enforced via `@nx/enforce-module-boundaries`.
- **Deterministic First:** Routing rules, policy evaluation, and explanation traces must be deterministic and auditable — never call an LLM to explain a routing decision.
- **Honest Benchmarks:** All latency, cost, and quality metrics must come from reproducible scripts with environment, model versions, and limitations documented.
- **Conventional Commits:** Follow `feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `perf:`, `chore:`.

## Pull Request Checklist

1. Branch from `main` using a descriptive name (`feat/...`, `fix/...`, `docs/...`).
2. Add or update unit/functional/contract tests covering your changes.
3. Run `pnpm build && pnpm typecheck && pnpm lint && pnpm test`.
4. Document architectural trade-offs in `docs/adr/` when introducing structural changes.
5. Never commit real API keys, `.env` files, or unredacted customer payloads.
