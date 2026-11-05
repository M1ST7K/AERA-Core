# Directory runtime smoke (non-mutating)

From an authorized environment after a **separately approved Core deployment**, run:

```sh
AERA_MCP_SMOKE_ORIGIN=https://api.aera-platform.ru pnpm test:mcp-directory-smoke
```

Optional authenticated test: provide `AERA_MCP_SMOKE_BEARER` from a **dedicated synthetic review workspace**, only through the process environment or secret manager. Never paste it into GitHub/Obsidian, shell history or report attachments. The script never prints the bearer and never calls `tools/call`, creates clients or authorizes workspaces.

Checks: exact protected-resource metadata, OAuth DCR/PKCE discovery, unauthenticated 401 challenge, optionally authenticated `server/discover` and scoped `tools/list`, readOnly/security annotations. HTTP requests time out and redirects are refused. This cannot substitute human ChatGPT/Claude consent/revocation testing, real 5+3 reviewer cases, production exact-SHA verification, synthetic account creation, or legal/portal owner approval.

The run is **not executed** in this PR. Do not treat a code-only script or an old production result as evidence for this release.
