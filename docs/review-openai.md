# AERA — OpenAI review handoff (draft, not submitted)

**Package:** `distribution/chatgpt/` is the ZIP root. MCP URL: `https://api.aera-platform.ru/v1/mcp`. OAuth: authorization server discovery + dynamic client registration (PKCE S256), no pasted API keys, server credentials or anonymous shortcut. Listing: AERA, category Productivity, 4 read-only tools, no commerce. Package version: 0.1.0. Publisher name/email and draft icon require owner verification.

**Review form:** Five positive and three negative cases are in `plugin.json`. They are currently **test plans**, not passed results. In the portal enter dedicated synthetic account credentials *securely*, a tenant accessible without MFA/magic links, and a recording URL after real playback tests. Upload ZIP only as an authorized draft; **do not click Submit or Publish** until owner explicitly approves that action.

**Sign-in:** ChatGPT discovers `/.well-known/oauth-protected-resource/v1/mcp`, `/.well-known/oauth-authorization-server`, registers through `/v1/oauth/mcp/register`, runs `/v1/oauth/mcp/authorize` with PKCE, and receives tokens through `/v1/oauth/mcp/token`. User selects the workspace and permitted scopes via `https://aera-platform.ru/connect-ai`. Reader scopes: `metrics.read`, `funnel.read`, `signals.read`, `ask.read`. Workspace admin can revoke in account settings. HTTP 401 challenge and malformed, denied and revoked tokens must be inspected during staging/live acceptance.

**Data boundary:** Results are business data from the authorized tenant, subject to masking and redaction. Data can reach the external AI host on explicit consent. No raw customer PII by default; no data mutation. Ask AERA quota applies.

**Enterprise domain restrictions:** OpenAI documents verified UserInfo with `openid`/`email` as a feature for ChatGPT Enterprise workspace domain restrictions, not as a universal prerequisite for every public MCP plugin. AERA does not implement it yet; confirm target review scope and implement separately before advertising Enterprise domain restrictions, using only genuinely verified email. Browser and OIDC integration tests, domain token, authentic test account, run reports, secure reviewer credentials, recording, legal sign-off and production auth enablement absent from repository evidence. Do not manufacture them.

References: https://developers.openai.com/plugins/deploy/submission and https://developers.openai.com/plugins/build/auth .

**Domain proof handler:** AERA Core serves `/.well-known/openai-apps-challenge` only when `AERA_OPENAI_DOMAIN_CHALLENGE_TOKEN` is set on the API server; the body is the exact portal-issued ASCII token, plain text without JSON. Do not commit it or activate without a real challenge.

**Brand asset:** proposed 512×512 listing logo is the exact existing AERA Website `public/icon.png`, not an invented mark; confirm approval for directory use. Package includes the image at `assets/aera-icon.png`.

## Publisher and portal prerequisites verified against current OpenAI documentation

The OpenAI plugin dashboard requires a verified individual/business publisher identity and account permissions `api.apps.write` to create or submit drafts and `api.apps.read` to inspect status. Projects configured for EU data residency cannot currently submit plugins with remote MCP servers; an eligible **global data residency** project is required. These are owner/account-level checks, not code implementation, and have not been verified on AERA's OpenAI Platform account.

The directory scan imports live tool annotations, input schema and `securitySchemes` from the **deployed** endpoint. Core PR #332 now declares per-tool OAuth schemes and 2026-07-28 request metadata; results must be rescanned only after a separately authorized Core deployment. The portal domain-ownership challenge must be the exact issued token, delivered only via server environment; no placeholder verifies domain. Do not enter reviewer credentials or secrets in the ZIP, GitHub, Obsidian or chat.
