# Google Analytics 4 — production configuration

Status: native connector contract for AERA Desktop/API.

## Google Cloud

Use a dedicated production Google Cloud project for AERA. Enable:

- Google Analytics Admin API;
- Google Analytics Data API.

Configure Google Auth Platform for the public AERA application. The connector requests only:

`https://www.googleapis.com/auth/analytics.readonly`

Do not add edit, user-management, Google Ads, profile, email or other scopes to the GA4 connector.

## Required API environment

All four values are required to enable the provider:

- `GOOGLE_ANALYTICS_CLIENT_ID`
- `GOOGLE_ANALYTICS_CLIENT_SECRET`
- `GOOGLE_ANALYTICS_REDIRECT_URI`
- `AERA_OAUTH_STATE_SECRET`

The production redirect URI must be the exact public API callback URL ending in:

`/v1/oauth/callback/google-analytics`

Example target origin:

`https://api.aera-platform.ru/v1/oauth/callback/google-analytics`

The client secret and state secret are server-only. Never expose them to Desktop, website bundles, logs, screenshots, analytics or Obsidian.

If the Google Analytics OAuth client is incomplete or absent, `/oauth/providers` reports the provider as not configured and the rest of AERA remains operational.

## Runtime flow

1. Desktop starts OAuth for the active workspace.
2. AERA API signs state containing provider, workspace, user, nonce and expiry.
3. Desktop opens only the fixed Google OAuth consent URL in the system browser.
4. Google returns the one-time code to the public HTTPS callback.
5. Nginx suppresses access logging for the callback route so the query string is not persisted.
6. The API exchanges the code server-side and lists accessible GA4 properties through the fixed Analytics Admin API origin.
7. Desktop receives only safe property descriptors plus an opaque selection id.
8. The user selects a property; AERA reserves the selection, activates the source and consumes it only after activation succeeds. Failed activation releases the reservation so the same selection can be retried until TTL expiry.
9. Access/refresh tokens remain in the server credential vault.

## Security invariants

- OAuth scope stays read-only.
- Google token, Admin API and Data API origins are fixed server-side.
- No caller-controlled URL receives a Google bearer token.
- Callback responses use `no-store`, `no-referrer` and `noindex`.
- Callback query strings are excluded from Nginx access logs.
- Authenticated status polling is rate-limited per user + workspace + nonce.
- Pending callback and property-selection records are bounded and expire automatically.
- Workspace membership/permission is revalidated during callback, polling and final selection.
- Desktop rejects a result when its active workspace changes during OAuth.

## Safe observability

Production logs may contain only coarse `[ga4-oauth]` phase events:

- callback accepted/denied;
- polling rate-limited;
- discovery ready/error;
- workspace id.

They must never contain OAuth code, signed state, nonce, access token, refresh token, client secret, user id, authorization header or the callback query string.

## Consent layers

Keep these separate:

1. website analytics consent for the AERA marketing site;
2. customer OAuth consent granting AERA read-only access to that customer's GA4 data;
3. Google Auth Platform verification/production publishing for the public AERA OAuth application.

Development/test credentials should use a separate Google Cloud project and test users.
