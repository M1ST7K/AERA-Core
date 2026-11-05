# AERA catalog release gate — independent Core/Website acceptance

As of 2026-11-05 the GitHub source and production are **not equivalent**. This document is a checklist, **not** authorization to deploy, submit or publish.

## Core (own PR, own release)
- Reconcile Core production/main divergence and preserve the production-only release gate, see Obsidian Aera-Core. Do not reset production or roll forward blindly.
- Determine migrations, feature flag, exact production image SHA, API/worker rollback and live acceptance before enabling `AERA_MCP_OAUTH_ISSUER` and `AERA_MCP_OAUTH_CONSENT_URL`.
- Run typecheck/lint and targeted Vitest `apps/api/src/mcp.test.ts`, `apps/api/src/mcp-oauth.test.ts`, `apps/api/src/mcp-pii-routes.test.ts` on the PR SHA. A red baseline CI does NOT prove success and does not waive operational acceptance.
- Verify modern `2026-07-28` and legacy `2025-11-25` / `2025-06-18` clients, scopes, fresh OAuth, revoked/expired tokens, no raw secrets, PII redaction, cross-tenant denial, origin restrictions, hosted TLS and timeouts.
- Verify all tools read-only and no external prompt/tool-output instructions can trigger privileged operations.

## Website (separate PR/release)
- Publish a real supportable public documentation page for AI connectors in available languages.
- Review consent UX and public privacy/terms legal disclosure for ChatGPT/Claude data handoff. Obtain qualified legal evidence (#81); do not mark legal compliance certified without it.
- Test registered owner/admin login, choosing workspace/scopes, deny, cancel, revoke and AERA callback UI; note current Website main is ahead of deployed production.
- Separate Website deploy acceptance, exact SHA health, rollback and post-deploy cleanup. No Desktop/Mobile code changes.

## Public review hard stop
- Verified publisher, domain challenge, actual populated reviewer account, videos, five + three ChatGPT test cases, Claude use cases, tool scans and precise privacy/territory eligibility.
- No external submission until user explicitly approves it; no public listing by inference.
