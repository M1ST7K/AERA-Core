# ADR-017: OAuth consent connect for amoCRM and Bitrix24

- Status: Accepted
- Date: 2026-10-10

## Context

ADR-015 connected amoCRM with a long-lived token and ADR-016 connected Bitrix24 with an inbound
webhook. Both make the customer find and paste a secret. The two CRMs most of our buyers use both
offer OAuth 2.0, which turns the connection into "Подключить → Разрешить". The AERA OAuth
applications are registered later, so everything must work, and report itself as unavailable,
without them.

## Decision

- **Flow.** The website calls `POST /v1/workspaces/:id/sources/oauth/:provider/start` (admin,
  rate-limited), keeps the returned `nonce` in an httpOnly cookie and sends the browser to
  `authorizeUrl`. Its callback posts `code`, `state` and the cookie nonce to
  `POST /v1/sources/oauth/:provider/complete`. `GET /v1/oauth/providers` tells the site which
  providers are configured. The connection is then created through the existing paths: the
  amoCRM route's stage mapping, or the Bitrix24 catalog preset.
- **State.** `base64url(JSON{v, p, w, u, portal?, n, exp}) + "." + HMAC-SHA256` with
  `AERA_OAUTH_STATE_SECRET` (≥ 32 chars), 10-minute TTL, 128-bit random nonce. Completion
  checks the signature in constant time, the expiry, the provider, that `u` is the session user,
  that the nonce equals the cookie nonce and that the user still administers `w`. A completed
  nonce is remembered in process memory until its state expires (single use); with several API
  instances a replay could reach another instance, where the provider still refuses the
  already-used authorization code.
- **SSRF.** The amoCRM code is exchanged at `https://{referer}/oauth2/access_token` only when
  `referer` is `{subdomain}.{amocrm.ru|amocrm.com|kommo.com}`. Bitrix24 portals must be
  `{name}.bitrix24.{cloud zone}`, the callback `domain` must equal the portal in `state`, and the
  token server is the fixed `https://oauth.bitrix24.tech/oauth/token/` from configuration; the
  callback's `server_domain` is never contacted.
- **Secrets.** Client ids and secrets come only from server configuration
  (`AMOCRM_CLIENT_ID|SECRET|REDIRECT_URI`, `BITRIX24_…`; a provider is configured when all
  three are set, a partial set is a configuration error). Tokens are stored only in the
  `CredentialVault` as `accessToken`, `refreshToken`, `expiresAt`; they are never logged or
  returned. The worker reads the same client variables to refresh tokens.
- **Refresh.** `@aera/connector-sdk` owns provider-neutral token handling: a token within five
  minutes of expiry (or answered with 401) is refreshed once; refreshes are serialised per
  connection in-process, the latest vault entry is re-read first (another request may have
  rotated it), and the rotated pair is written to the vault before it is used. Connector
  contexts gained an optional `credentialStore` for this; probes have none, so they never
  refresh. A refused refresh is `AUTH_REVOKED` → the existing `auth_required` job state and
  `action_required` health; metrics stay unavailable (`null`) as for any failed source.
- **amoCRM** (`@aera/connector-amocrm`) accepts the OAuth set next to the long-lived token.
  Refresh tokens are single-use (amoCRM docs), so the persist-before-use rule matters most here.
  `amocrm.com` joins the fixed zone list.
- **Bitrix24** runs on `@aera/connector-rest` with the new `oauth2` auth kind
  (`{ kind: 'oauth2', client, paramName? }`): the token goes into `Authorization: Bearer` or a
  query parameter (Bitrix24: `auth`), and refreshes go through the server-configured client named
  `client`, whose token endpoint is part of that configuration — a stored or user-supplied REST
  configuration cannot point a refresh (and the client secret) at another host. `oauth2` asks the
  customer for no secret; REST credential rotation answers `OAUTH_REAUTH_REQUIRED`.
- **Presets** may carry `keyUrl` (with `{{field}}` placeholders) and `keySteps`, set only where
  the provider's official documentation names the page.

## Consequences

- Bitrix24 OAuth requires the AERA application to be installed on the customer's portal
  (Bitrix24 docs: authorization for an uninstalled application fails). The website must lead the
  customer through the Market installation before "Подключить".
- In-memory nonce bookkeeping and refresh serialisation are per process. Sync jobs are leased per
  connection, which keeps concurrent refreshes across workers rare; a durable lock is follow-up
  work if several workers ever sync one connection at once.
- No schema change: tokens use the existing encrypted credential row.
