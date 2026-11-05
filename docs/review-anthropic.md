# AERA — Anthropic / Claude directory review handoff (draft, not submitted)

**Type:** Single remote, read-only MCP connector (NOT a local MCPB and NOT a claimed MCP App UI). **Endpoint:** `https://api.aera-platform.ru/v1/mcp`, stable HTTPS URL. **Brand:** AERA (logo pending owner approval); **website:** https://aera-platform.ru; **support:** https://aera-platform.ru/contacts; **privacy:** https://aera-platform.ru/privacy; **terms:** https://aera-platform.ru/terms.

**Value:** Reports verified business KPIs with source/freshness, observed CRM funnel, explainable signals, bounded Ask AERA responses. Users are AERA workspace owners/admins. All four tools are read-only and carry `title`, `readOnlyHint`, `destructiveHint`. No customer record mutation or cross-tenant access. Data masking applies. Security and AI quota restrictions remain in place.

**OAuth:** Claude connects by selecting OAuth (dynamic registration) and user approval via AERA Website `/connect-ai`; never paste raw access tokens into submission. Production issuer metadata and real Claude OAuth auth/refresh/revoke must be verified. Custom bearer key setup is an internal/private alternative, **not** public directory authentication.

**Reviewer test plan:** discover 4 tools, authenticate as synthetic admin, run get_metrics/get_funnel/get_signals/ask_aera against deterministic non-sensitive tenant, reject unauthorized workspace/absent scope/invalid params, deny consent, revoke and confirm 401, test token refresh replay, confirm PII hidden and helpful errors, inspect latency and response size. Save true logs only after performing checks.

**Portal:** As of the 2026-09-25 Anthropic announcement, developers on eligible paid Claude plans can submit a single remote MCP connector in the directory submission portal; plugin bundles are a separate path and may require a GitHub-hosted repo. Use the **single remote connector** path; the Core monorepo is not a publicly distributed Claude plugin. Confirm current account permissions and listing fields inside the portal. No submission or publication without separate owner approval.

**Open:** Account access/permissions, legal cross-border review, real provider-side smoke, dedicated demo login and owner-approved icon/listing, portal-specific fields and reviewer feedback. No production deploy is authorized.

References:
- https://claude.com/resources/articles/build-plugins-for-claude
- https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy
- https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp

## 2026 review follow-up: Claude registration mode and remaining portal gates

Claude's September 2026 directory announcement confirms support for the 2026-07-28 stateless MCP protocol. The current custom connector OAuth wizard may default to **Use Claude's published identity (CIMD)**; AERA currently implements **RFC 7591 DCR only**. Select **Register automatically** (not CIMD) for the live authenticated test unless AERA has separately implemented CIMD. Validate the exact URL, issuer, callback, PKCE, resource audience, and per-request MCP metadata in the actual Claude product.

The directory requires an eligible paid Claude account and portal-specific fields/account access. No authorized session to that portal or actual Claude consent round-trip was available for this code review. **No Anthropic submission is authorized.** Reviewer walkthrough, confirmed legal recipients, performance evidence, and vendor feedback remain open.
