# ADR-019 — Desktop OAuth browser handoff

- Status: Accepted
- Date: 2026-10-13
- Owners: AERA platform
- Related: ADR-001, ADR-017, ADR-018

## Context

AERA Desktop is a Tauri application. OAuth providers such as Google require the user to complete consent in a real browser. The current Desktop capability set deliberately does not grant arbitrary external-browser or shell access, and provider OAuth credentials must remain server-side.

The native Google Analytics flow introduced after ADR-018 also has a post-consent selection step: Google authorization is followed by server-side GA4 property discovery and then an explicit property selection. A Desktop solution must therefore return the browser result to the authenticated Desktop session without putting an OAuth client secret, authorization code, access token, or refresh token into the Tauri webview URL or local storage.

## Decision

Use the system browser with a public HTTPS callback and an authenticated Desktop polling bridge. Do not use a custom URI scheme and do not embed the provider consent page in the Tauri webview.

### Flow

1. Desktop requests OAuth start from the AERA API using its normal authenticated API session.
2. API creates the signed OAuth state and a random nonce exactly as defined by ADR-017. The state binds provider, workspace, user, nonce and expiry.
3. Desktop opens only the server-returned authorization URL after validating its origin against the provider allowlist. The Tauri permission must be narrowly scoped to approved HTTPS OAuth origins; arbitrary shell commands and arbitrary URLs remain forbidden.
4. Provider redirects to AERA's registered HTTPS callback. The callback endpoint validates the signed state and nonce before exchanging the authorization code server-side.
5. The API stores only a short-lived pending OAuth result keyed by an opaque nonce/selection identifier. Provider access/refresh tokens remain server-side.
6. The browser shows a minimal AERA success/error page and may be closed. It does not receive an AERA access token and does not need to share the Desktop login session.
7. Desktop polls an authenticated status endpoint using the original opaque nonce. The API rechecks live workspace membership and permission before returning a safe result.
8. For providers that require an additional choice (GA4 property selection), Desktop receives only safe descriptors plus an opaque selection id, displays the picker and sends the selected id back to the API. The source is activated only after that selection.
9. Pending callback/status records expire quickly, are single-use and are deleted on completion or expiry.

### Google Analytics specifics

- Authorization origin: `https://accounts.google.com`.
- OAuth token exchange: server-side only at Google's configured token endpoint.
- Scope: `https://www.googleapis.com/auth/analytics.readonly` only.
- GA4 property discovery: server-side through Google Analytics Admin API.
- Data API / Realtime API calls: server-side through the integration runtime using vault-backed OAuth refresh.
- Desktop receives no Google access token, refresh token, client secret or raw authorization code.

## Tauri capability rules

Any implementation that changes Tauri capabilities must be isolated and reviewed separately from the provider backend work.

The allowed capability must:

- open HTTPS URLs only;
- restrict hosts to an explicit OAuth-provider allowlist;
- reject `file:`, `javascript:`, custom schemes and arbitrary user-provided origins;
- not grant a general shell-execution capability;
- not allow provider redirect URLs or query parameters to alter the permitted origin list;
- keep the existing CSP restrictive.

The browser-opening helper must receive a URL created by the API and validate the provider/host before invoking the Tauri plugin.

## Why not an embedded webview

OAuth providers can reject or constrain embedded user agents, and an embedded page would unnecessarily broaden the Desktop webview's trust boundary. The system browser preserves the provider's normal authentication controls and keeps Google credentials outside AERA Desktop.

## Why not a custom `aera://` callback

A custom scheme would require OS protocol registration, deep-link permissions and additional redirect handling across Windows packaging/update paths. The public HTTPS callback plus polling bridge works with the existing confidential-client/server-side token model and avoids exposing an authorization code to the Desktop process.

## Failure and recovery

- Expired state or pending record: user restarts connection.
- Browser closed before consent: pending state expires; no source is created.
- API restart before property selection: pending in-memory selection may be lost in the first implementation; user reconnects. If horizontal scaling/restart continuity becomes required, move pending grants to a TTL-backed shared store without changing the public contract.
- User loses workspace permission between start/callback/poll/select: fail closed and do not activate the source.
- Provider revokes consent later: integration runtime reports auth revoked and asks the user to reconnect.

## Consequences

Positive:

- OAuth secrets remain server-side.
- Desktop needs only a narrowly scoped browser-open capability.
- No browser/Desktop shared session is required.
- The same bridge can support Google Analytics and future OAuth providers.
- GA4 property picker remains explicit and safe.

Costs:

- Requires a public callback/status bridge in the API surface.
- Adds one short polling phase to Desktop UX.
- Requires a separate Tauri permission/CSP review before UI implementation.

## Acceptance gates

Before enabling Desktop OAuth in production:

1. API callback verifies state/nonce/provider/user/workspace and is replay-safe.
2. Status polling is authenticated, rate-limited, user-bound and TTL-limited.
3. No OAuth credential appears in browser HTML, Desktop URL, API response, logs or telemetry.
4. Tauri capability tests prove arbitrary external URLs and shell execution remain unavailable.
5. OAuth provider allowlist is covered by tests.
6. Full repository gate passes: format, lint/typecheck, unit/contract tests, Desktop build and Tauri fmt/clippy.
7. Production OAuth redirect URI exactly matches the URI registered with the provider.
