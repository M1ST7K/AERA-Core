# ADR-021: Sign-in through AERA for remote MCP clients (OAuth 2.1)

Status: accepted for implementation, 2026-11-04.

## Context

The read-only MCP endpoint (`/v1/mcp`) accepted only a fixed workspace key (`aera_live_…`). Users had
to create a key and paste it into ChatGPT or Claude. The public ChatGPT directory and Claude's
standard connector flow expect the MCP authorization contract: OAuth 2.1 with protected-resource
metadata, PKCE and (for clients that are not pre-registered) dynamic client registration.

## Decision

Core becomes a small OAuth 2.1 authorization server dedicated to the MCP resource. It is not a
general identity provider and does not issue tokens for any other API.

- Discovery: RFC 9728 `/.well-known/oauth-protected-resource[/v1/mcp]` and RFC 8414
  `/.well-known/oauth-authorization-server[/v1/mcp]` at the API origin root (served before the `/v1`
  router). An unauthenticated MCP call answers 401 with
  `WWW-Authenticate: Bearer resource_metadata="…"`.
- Clients: RFC 7591 dynamic registration of **public** clients only (`token_endpoint_auth_method:
none`). Redirect URIs must be https, or http on loopback only; no fragment/userinfo. Rate-limited.
- Authorization: authorization code + mandatory PKCE S256, RFC 8707 `resource` must be the MCP URL
  when present, RFC 9207 `iss` on every redirect. An unknown client or unregistered redirect never
  redirects (HTML error page instead). Opening requests is rate-limited per IP and per client (429).
- Consent: the request is stored for 10 minutes and the browser is sent to the website consent page
  (`AERA_MCP_OAUTH_CONSENT_URL?request=…`). The signed-in user picks a workspace and may narrow the
  scopes. Only an **active owner/admin of an active workspace** can approve; the page shows the
  redirect host so the user sees where data goes. A decision is recorded once (atomic).
- Tokens: opaque random tokens, stored only as SHA-256 digests. Access `aera_oat_…` 1 h, refresh
  `aera_ort_…` 30 days with rotation; every rotated-out refresh token is kept (as a digest) in
  `mcp_oauth_refresh_history` for the grant's life, so reuse of any earlier one, or losing a
  concurrent rotation race, revokes the whole grant. Code
  `aera_oac_…` 5 min, single use; consuming it and creating the grant is one transaction, and a
  replayed (or concurrently raced) code revokes the grant issued from it. Refresh may only
  narrow scopes.
- Every MCP call and refresh re-checks that the approving user still has an enabled account and is
  owner/admin of the workspace;
  otherwise the token is rejected (and on refresh the grant is revoked).
- Owners/admins see connected apps (`GET /v1/workspaces/:id/ai-connections`) and disconnect them
  (`DELETE …/:grantId`). Clients can revoke via RFC 7009 `/v1/oauth/mcp/revoke`.
- Audit: `mcp_oauth.approved`, `mcp_oauth.revoked`, `mcp_oauth.mcp_call` (security admin log).
- Workspace keys keep working unchanged; the MCP route tries a key first, then an OAuth token.
- Off by default: enabled only when both `AERA_MCP_OAUTH_ISSUER` (API origin, https in production)
  and `AERA_MCP_OAUTH_CONSENT_URL` are set.

Storage: migration `0069_mcp_oauth` adds `mcp_oauth_clients`, `mcp_oauth_authorizations`,
`mcp_oauth_grants` (reversible; no raw secrets, no personal data beyond user/workspace ids).

## Consequences

- ChatGPT and Claude connect with "Sign in through AERA" instead of a pasted key; scopes and PII
  masking are the same as for keys.
- Not supported yet: Client ID Metadata Documents, confidential clients, JWT access tokens, token
  introspection. Registrations are not garbage-collected yet (rows are tiny; a cleanup job can follow).
