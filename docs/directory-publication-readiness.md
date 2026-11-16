# AERA — ChatGPT / Claude directory release gate (2026-11-05)

**Status: NOT READY TO SUBMIT / NO PUBLIC SUBMISSION AUTHORIZED.**

**Latest review branch (05.11):** Core PR #332 modern MCP metadata, scoped OAuth `securitySchemes`, mandatory protected-resource audience, internal-error redaction, optional portal challenge and verified 4-file ZIP built from the canonical AERA site icon. No hosted CI step evidence; production Core still diverges from main. This document is a pre-submission handoff, **not** a release authorization.

Scope: shared AERA-Core backend remote MCP + OAuth; public AERA-Website separately owns legal pages, consent UI, customer-facing connector guide and challenge-domain routing. Website, Mobile and Desktop do not share implementation PRs. Production Core is known to differ from GitHub `main`; no main-to-production rollout is approved by this dossier.

## Code audit (Core main at 0c943d538110add525dde51bbd63c2614a2e364c)

| Area | Source status | Gate |
| --- | --- | --- |
| Read-only MCP | Four scoped tools, annotations, PII policy and audit in `apps/api/src/mcp.ts` | Exact deployed-SHA remote transport, ChatGPT and Claude tool scan |
| MCP protocol | Stateless MCP 2026-07-28, per-request version/method routing; malformed tool arguments and optional body-version mismatch now rejected | Test under production client, content-type/HTTP/CORS/streamability edge acceptance |
| OAuth 2.x | DCR, metadata, PKCE S256, issuer, hashed credentials, refresh replay revocation, owner/admin consent and workspace binding in `mcp-oauth.ts` | ENV enablement, migrations, live authorize/token/revoke, tenant isolation, redirect URI audit |
| OpenAI Enterprise workspace domain restrictions | OIDC `openid`/`email` scopes, UserInfo with verified email and OpenID discovery are **not implemented** | Optional additional Enterprise domain-protection feature; confirm review/account scope before promising support. Never fabricate `email_verified` |
| Consent | Website `/connect-ai` exists | Signed-in production end-to-end acceptance, denied and revoked flows |
| Privacy and legal | Website privacy/terms/contact/security pages exist | Owner/legal confirmation for cross-border AI assistant data transfer and reviewer data handling |
| Availability | Live public MCP reachability not verified during repository audit | TLS, public route, well-known discovery, OAuth, tool list, rate limit and denial probes |
| Business state | AI quota, workspace read authority and PII policy enforced in source | Synthetic reviewer tenant, data freshness/limitations fixture, no real customer data |
| CI/release | Core CI formatting baseline red; production release branch diverged from `main` | Separate Core rollout reconciliation/migration/rollback/clean host acceptance |

## Mandatory external release checklist (all remain OPEN)

- [ ] Owner confirms AERA publisher identity, use of canonical Website logo and listing claims; legal acceptance for transfer of business data to OpenAI/Anthropic.
- [ ] Verify OpenAI Platform business/individual identity and `api.apps.read`/`api.apps.write` permissions; use an eligible global-residency project (MCP remote submissions currently unavailable from EU-data-resident projects).
- [ ] Verify eligible Anthropic/Claude paid account and provider-side permission to submit a single remote MCP connector; select DCR **Register automatically**, not CIMD, until implemented.
- [ ] Decide whether to support OpenAI Enterprise domain restrictions; if required for target use, implement OIDC `openid`/`email`/UserInfo from the actual verified AERA user source and update Website consent. This Enterprise protection is separate from baseline MCP OAuth.
- [ ] Reconcile Core diverged production, prepare authorized Core release TZ; stage with migrations, rollback; deploy only after TZ closed.
- [ ] Enable and independently verify OAuth discovery and PKCE/DCR against public HTTPS MCP endpoint with real ChatGPT/Claude clients. Confirm the OpenAI tool scan sees `securitySchemes` and all four read-only annotations. For Claude, choose automatic registration rather than published-identity CIMD.
- [ ] Complete live tenant-boundary, PII masking, revoke/refresh race and header/body protocol checks, error handling, token budget.
- [ ] Publish Website connector guide and validate consent/privacy/terms/support URLs, localized routes and external processor disclosures.
- [ ] Obtain portal-issued domain verification token; configure `AERA_OPENAI_DOMAIN_CHALLENGE_TOKEN` in the Core API deployment **out of source control** to serve its exact plaintext at `/.well-known/openai-apps-challenge`; verify token/host and clear it when no longer needed. Handler is optional and inactive without the env value.
- [ ] Prepare **synthetic** non-MFA reviewer account with a dedicated workspace and deterministic data; enter credentials only via secure portal form.
- [ ] Execute and record all 5 positive + 3 negative OpenAI cases and Anthropic tool discovery/revocation/denial scenarios; attach screenshots only if required for an MCP App.
- [ ] Record review video at an accessible URL; upload ZIP draft only with owner approval. Public submission separately requires explicit owner confirmation.
- [ ] After approval, obtain explicit owner decision for directory publication; approval is not automatic publication.

## Sources checked 2026-11-05

- OpenAI packaging: https://developers.openai.com/plugins/build/plugins
- OpenAI submission: https://developers.openai.com/plugins/deploy/submission
- OpenAI review: https://developers.openai.com/plugins/deploy/app-review
- OpenAI OAuth: https://developers.openai.com/plugins/build/auth
- Anthropic 2026 directory portal: https://claude.com/resources/articles/build-plugins-for-claude
- Anthropic policy: https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy

**Evidence rule:** repository code, package readiness, production validation, portal draft creation, reviewer acceptance and public publication are different milestones; never conflate them.

## Historical package review (ZIP removed from main)

- The prior pre-submission ZIP was validated in PR #332 but **removed from `main` in cleanup PR #553**; no reviewer ZIP is shipped or stored in this repository now. When publication is authorized, regenerate a new archive from `distribution/chatgpt/` and revalidate its contents, origin, OAuth behavior and branding before upload. The Website `public/icon.png` source is the approved icon source, but historic byte checks do not certify a future package.
- This static integrity verification does not prove ZIP portal upload, OAuth onboarding, production reachability or any human reviewer acceptance. Keep all those gates OPEN.
