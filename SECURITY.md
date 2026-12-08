# Security Policy

**ArbiterGate** sits on the critical inference boundary between applications and LLM providers. We take security reports seriously.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.1.x` (in development) | Yes |

## Reporting a Vulnerability

**Do not open a public GitHub issue for security vulnerabilities.**

Please report security issues privately using GitHub Security Advisories on `andrewsilva/ArbiterGate`. Include:
- Affected component or endpoint
- Minimal reproduction steps or proof-of-concept
- Potential impact (e.g., policy bypass, SSRF, cross-project data leak, secret exposure, budget bypass)

We aim to acknowledge reports within 48 hours and publish coordinated fixes promptly.

## Security Design Guarantees

- Provider credentials are never returned to gateway consumers or written to logs.
- Mandatory privacy policies (`hard_constraint`) always fail closed and are never bypassed during fallback or escalation.
- Prompts and full responses are not persisted or logged by default.
- Custom provider base URLs are validated against SSRF policies.
- See [docs/architecture/threat-model.md](docs/architecture/threat-model.md) for the full threat model.
