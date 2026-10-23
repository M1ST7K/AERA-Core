# ADR-020: Durable OAuth state consumption and server-side S256 PKCE

Status: accepted for implementation, 2026-10-23.

## Context

The existing signed OAuth state already binds a random nonce, user, workspace, provider and expiry.
Its in-process consumed-nonce map did not survive an API restart or protect callbacks handled by
different instances. Broad direct-provider rollout also requires PKCE where the provider supports it.

## Decision

Keep the existing OAuth routes, state signature, scope compilation, exact token URL allowlists,
credential vault and refresh lifecycle. Do not introduce a second OAuth framework.

The workspace repository atomically records a SHA-256 nonce hash, user id, provider and timestamps.
`oauth_state_consumptions` has a unique primary key on workspace + nonce hash. PostgreSQL uses
`INSERT ... ON CONFLICT DO NOTHING RETURNING`; the memory store implements the same contract.
Expired rows are cleaned only within the bound workspace. The table contains no authorization code,
access token, refresh token, client secret, PKCE verifier or full signed state.

Ordinary callbacks consume the state after binding/access validation and before exchanging a code.
The existing GA4 retry bridge retains its pre-exchange retry behavior: it commits durable consumption
after successful exchange and before creating a property-selection grant. Its staged exchange is
reused for discovery retries. Across API instances, at most one successful exchange is accepted by
AERA; the provider's one-time code semantics still apply to competing token requests. A fully durable
GA4 browser/selection staging store is a separate remaining improvement, not claimed by this change.

Provider specs opt into S256 PKCE. The verifier is a domain-separated HMAC-SHA256 over the signed
state using the server's existing state key, encoded as 43 base64url characters. The random 128-bit
state nonce makes every consent independent; the verifier has 256-bit PRF output. Public knowledge
of the signed state or its MAC does not reveal the verifier. Derivation is stateless across API
instances and restarts, without exposing the verifier in browser state or persisting temporary
plaintext secrets. The authorization request carries only SHA256(verifier) and `S256`; the verifier
is supplied only to the server-to-server token exchange.

The signed state records PKCE negotiation so a consent started before deployment remains usable
for its remaining TTL. Google Ads and GA4 enable PKCE in this wave. Other providers opt in after
their official contract is verified; plain PKCE is not implemented.

## Migration

Migration `0030_oauth_state_consumptions` adds one table, two foreign keys and one expiry index. It
does not alter business data or existing credentials. Drizzle's old latest schema snapshot was 0007
while SQL migrations already reached 0029: generated unrelated DDL was excluded from 0030, and the
new snapshot reflects the already-existing schema plus this table. The journal timestamp is strictly
greater than 0029 so existing databases apply the new migration even though earlier manually dated
migrations use future timestamps.

## Validation

- Memory/PGlite parity: competing consumes, expiry, binding isolation and injected workspace input.
- Reconstructed API and database adapters reject an already accepted state.
- Real PostgreSQL: 40 competing calls through independent database connections accept exactly one.
- Fresh real PostgreSQL migration chain and existing job concurrency regressions.
- RFC 7636 S256 vector, per-state/per-key verifier separation, actual start challenge versus token
  request verifier, and absence of verifier in browser responses.
- Existing GA4 browser, discovery and selection recovery flows.

Official references: [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636),
[Google OAuth library PKCE example](https://github.com/googleapis/google-auth-library-nodejs/blob/main/samples/oauth2-codeVerifier.js).

## Remaining rollout work

Provider-side revoke, durable GA4 staging, additional provider specs/adapters, application
registration, Website capability synchronization and real new-consent smoke remain separate work.
This ADR does not declare the all-provider rollout complete.
