# AERA remote MCP: ChatGPT and Claude

Status: production contract. Verified against the public client documentation on 2026-10-31.

AERA exposes a **read-only remote MCP server** backed by the same workspace authorities as the product. It does not expose SQL, connector credentials, raw provider payloads or mutation tools.

## Endpoint and protocol

Production endpoint:

```text
https://api.aera-platform.ru/v1/mcp
```

Protocol:

```text
MCP-Protocol-Version: 2026-07-28
```

AERA follows the stateless MCP 2026-07-28 transport. That revision removed the `initialize` / `initialized` session handshake and `Mcp-Session-Id`. Each request carries the version in the header and in `params._meta` alongside required client capabilities, plus routing headers. A client may call `server/discover`, then `tools/list` and `tools/call`; discovery is optional in the protocol.

The server requires:

```http
Authorization: Bearer aera_live_...
MCP-Protocol-Version: 2026-07-28
Mcp-Method: <json-rpc method>
Mcp-Name: <tool name>   # tools/call only
Content-Type: application/json
```

The API key workspace is authoritative. A path or model request cannot switch a key into another workspace.

## Create a workspace key

Create/list/revoke operations use an authenticated AERA user session and require the existing workspace audit/admin permission.

Create:

```http
POST /v1/workspaces/<workspaceId>/api-keys
Authorization: Bearer <AERA user session token>
Content-Type: application/json

{
  "name": "Claude / finance read-only",
  "scopes": ["metrics.read", "funnel.read", "signals.read", "ask.read"]
}
```

The create response returns the `aera_live_...` secret **once**. AERA stores only its SHA-256 digest. Put the secret in the client credential store immediately; do not paste it into prompts, source files, issue bodies or logs.

Use the minimum scopes needed:

| Scope          | MCP tool      | Reads                                                                      |
| -------------- | ------------- | -------------------------------------------------------------------------- |
| `metrics.read` | `get_metrics` | Canonical metrics for 7/14/30/90 days with trust/provenance/comparison     |
| `funnel.read`  | `get_funnel`  | Provider-native CRM funnel, stages, conversion evidence and limitations    |
| `signals.read` | `get_signals` | Explainable AERA insights and CRM stage-drop signals                       |
| `ask.read`     | `ask_aera`    | Ask AERA over bounded canonical facts; AI quota/product access still apply |

Revoke a key immediately if it is exposed. Revocation is checked on every machine request.

## Connect Claude

Claude's current remote custom connectors can send fixed request headers, so an AERA workspace key can be used directly.

1. In Claude, open **Customize → Connectors**. On Team/Enterprise, an owner/admin may need to add the connector under the organization connector settings first.
2. Choose **Add custom connector** / **Custom → Web**.
3. Name it `AERA` and use:

   ```text
   https://api.aera-platform.ru/v1/mcp
   ```

4. In authentication/request headers, configure a fixed header:

   ```text
   Authorization: Bearer aera_live_<one-time-secret>
   ```

5. Finish the connector setup, enable AERA for the conversation, and review the discovered tools. The server exposes only the tools allowed by that key's scopes.

Claude reaches remote connectors from Anthropic's cloud, not from the local machine. The production MCP endpoint therefore has to remain publicly reachable over HTTPS (or the deployment firewall must follow Anthropic's documented network requirements).

Official Claude instructions (current as of the verification date):

- https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
- https://support.claude.com/en/articles/11176164-use-connectors-to-extend-claude-s-capabilities

### Current Claude OAuth UI selection (directory verification)

Claude's custom connector setup now offers **Use Claude’s published identity (Recommended)**, **Register automatically**, and **Use your own OAuth client**. The AERA server in this review branch advertises DCR but **does not implement Client ID Metadata Documents (CIMD)**. Select **Register automatically** for OAuth and inspect the generated client ID and callback through the authorized test flow. Do not select the Claude published-identity mode until AERA implements and verifies CIMD. This instruction applies to an end-user custom connector and the Anthropic remote-connector review handoff; no provider credentials belong in GitHub.

This client-choice note supersedes the older generic instruction to leave client ID/secret empty. The private fixed-bearer alternative is a different, non-public authentication mode.

## Connect ChatGPT

### Private/internal plugin: fixed bearer key

A private plugin can authenticate MCP with a fixed workspace bearer key. OpenAI's current portable plugin manifest supports this as MCP `api_key` authentication with `headerScheme: "bearer"`.

A private/internal plugin can declare the AERA server like this (`mcp.json`):

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  "mcpServers": {
    "aera": {
      "type": "streamable-http",
      "url": "https://api.aera-platform.ru/v1/mcp",
      "extensions": {
        "com.openai": {
          "auth": {
            "type": "api_key",
            "headerScheme": "bearer"
          }
        }
      }
    }
  }
}
```

The manifest describes **how** the credential is sent; it must not contain the `aera_live_...` value. Supply the key only through the client's credential/setup flow.

OpenAI's current plugin documentation explicitly notes that API-key declarations are **not supported by the public submission portal's connection form**. Do not work around that by committing a key or making AERA anonymous.

For internal testing, follow the current ChatGPT plugin flow and use a private plugin/package that declares the bearer-key scheme. The remote URL remains:

```text
https://api.aera-platform.ru/v1/mcp
```

Official OpenAI documentation (current as of the verification date):

- https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt
- https://developers.openai.com/plugins/build/plugins
- https://developers.openai.com/plugins/build/auth

### Public ChatGPT publication

Public ChatGPT plugins use the MCP OAuth 2.1 flow. AERA supports it (see **Sign in through AERA**
below): declare the server without an `api_key` auth block and ChatGPT discovers the authorization
server from `WWW-Authenticate` / `/.well-known/oauth-protected-resource/v1/mcp`.

The existing workspace key remains useful for private/internal plugins, API integrations and direct
MCP clients that support fixed bearer headers.

## Sign in through AERA (OAuth 2.1, no pasted key)

When `AERA_MCP_OAUTH_ISSUER` and `AERA_MCP_OAUTH_CONSENT_URL` are set (see ADR-021), ChatGPT and
Claude can connect by adding only the URL `https://api.aera-platform.ru/v1/mcp` with authentication
**OAuth** (Claude: leave the client id/secret empty; ChatGPT: "OAuth", dynamic registration).

1. The client registers itself (`POST /v1/oauth/mcp/register`) and opens
   `/v1/oauth/mcp/authorize` with PKCE S256.
2. AERA sends the browser to the website consent page. The user signs in, chooses the workspace and
   the scopes. Only an owner/admin can approve. The page shows where the data will go.
3. The client exchanges the code at `/v1/oauth/mcp/token`, gets a 1-hour access token and a 30-day
   rotating refresh token.
4. Owners/admins see and disconnect connected apps in the cabinet
   (`GET/DELETE /v1/workspaces/:id/ai-connections`).

Production env (API runtime):

```text
AERA_MCP_OAUTH_ISSUER=https://api.aera-platform.ru
AERA_MCP_OAUTH_CONSENT_URL=https://aera-platform.ru/connect-ai
```

No nginx change is needed: the API host already proxies every path (including `/.well-known/…`) to
Core.

## Direct protocol smoke test

`server/discover`:

```bash
curl -sS https://api.aera-platform.ru/v1/mcp \
  -H 'Authorization: Bearer aera_live_REDACTED' \
  -H 'Content-Type: application/json' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: server/discover' \
  --data '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

Scoped tool list:

```bash
curl -sS https://api.aera-platform.ru/v1/mcp \
  -H 'Authorization: Bearer aera_live_REDACTED' \
  -H 'Content-Type: application/json' \
  -H 'MCP-Protocol-Version: 2026-07-28' \
  -H 'Mcp-Method: tools/list' \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The returned tools must be a subset of the key's scopes. No write/mutation tool is valid for AERA MCP.

## Security / 152-ФЗ rules

- Give each integration its own key and minimum scopes.
- Never reuse a human session token as the MCP machine key.
- Never put the one-time raw workspace key in source control, screenshots, prompts or tickets.
- Rotate by creating a replacement key, switching the client, then revoking the old key.
- Personal data in MCP is hidden by default (`email`, `phone`, `name`, `notes`, `contactId`). The owner
  sets per-field `hidden` | `mask` | `open` via `GET/PUT /v1/workspaces/:id/mcp/pii`. Tools stay
  read-only. Every `tools/call` is audited with the levels in force (`piiEmail`, `piiPhone`, …).
- Treat all MCP output as workspace business data. The client/provider receiving the result is still
  an external data-processing boundary that the workspace owner must approve under the applicable
  policy and agreements.
- Audit records contain key/tool/scope/outcome and PII-level metadata; they do not copy prompts,
  secrets or returned business payloads.

MCP 2026-07-28 errors follow the spec: an unsupported version is `-32022` with `data.supported` and `data.requested`. The Core rejects missing version/capabilities or unsupported revisions rather than silently accepting a legacy-header-only request. Existing private clients need to include `params._meta` before this version is deployed. Published OAuth tools advertise per-tool `securitySchemes` with the exact read scope.

## OAuth resource audience invariant

The remote MCP authorization flow **requires** the canonical protected resource URI `https://api.aera-platform.ru/v1/mcp` in both the authorization request and the authorization-code token exchange, as expected by the current MCP OAuth contract. Missing or foreign resource identifiers fail with `invalid_target`. The issued grant is always bound to the exact MCP resource; refresh tokens retain that grant audience. An already-approved external client that omits `resource` must update its OAuth handshake before rolling out this Core release.

## Legacy Claude/ChatGPT MCP clients

Clients using MCP 2025-11-25 or 2025-06-18 can initialize with `initialize` on the same authenticated `/v1/mcp` endpoint (no modern method routing headers). On these versions tool result envelopes are standard legacy JSON-RPC rather than the MCP 2026 `resultType: complete` envelope. Tool authorization, workspace selection, audit, rate limits and the read-only/no-PII defaults remain unchanged. If neither protocol-version header nor body protocol metadata is present, the server accepts only legacy requests; explicitly modern metadata without a version header is rejected to avoid downgrade. Public OAuth authorization and token exchange still require the exact MCP resource URL.
