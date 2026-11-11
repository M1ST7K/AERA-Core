# MoySklad Vendor API — registered AERA app / server-side security contract

Status: **foundation in draft, not deployed or installable** (2026-11-11).
Scope: AERA-Core only; Website, Desktop and Mobile are separate projects.
Official contract: https://dev.moysklad.ru/doc/api/vendor/1.0/ ; source https://github.com/moysklad/api-vendor-1.0-doc

## Registered app

- appId: `146d9605-e646-489c-b8c0-403a341a396d`
- appUid: `aera.aera`
- Distribution: **developer draft**, **not** approved, published or connected.
- The solution currently uses a temporary `https://example.com/aera-draft-only` endpointBase.
- The XML uses `scope=custom`, read-only permissions; no `admin` scope.
- Any real endpoint URL must be checked against the deployed public reverse proxy and the actual Hono API mount before replacing the draft descriptor.

## Secrets and process

The owner supplied an existing Vendor `secretKey` and opted to retain it. This repository **must never** contain its value or a copy of an install/access token. A developer-side JWT fixture uses a different, hardcoded test-only key.

At authorized release time, inject the real value into the protected VPS runtime secret store as
`AERA_MOYSKLAD_VENDOR_SECRET_KEY` alongside:

```text
AERA_MOYSKLAD_VENDOR_APP_ID=146d9605-e646-489c-b8c0-403a341a396d
AERA_MOYSKLAD_VENDOR_APP_UID=aera.aera
AERA_MOYSKLAD_VENDOR_SECRET_KEY=[secret manager only, never in GitHub]
```

No secrets in PR, issue, Obsidian, shell history, CI, logs, screenshots or test fixtures. This is a **configuration contract**, not proof that the variables exist on VPS. Production configuration changes/deploy require explicit owner authorization with `aera-production`. Consider key rotation as a security improvement because its value was already sent through a chat; it is not silently performed.

## What the foundation PR covers

`apps/api/src/moysklad-vendor-auth.ts`:
- complete validated env configuration, no silent partial configuration;
- JWT `HS256` signature and header validation using constant-time digest comparison;
- `iat`, `exp`, max 300-second token lifetime and `jti` constraints;
- **required atomic durable replay-store interface**: in-memory replay-only checks are forbidden in production;
- exact appId check, no parsing/trusting unsigned provider content before verification.

These functions are **not wired to HTTP routes yet**; no handler responds to install/remove callbacks.

## Required before installing even a test account

1. Persistent PostgreSQL install journal and transactional/replay-safe unique `jti` table with bounded expiry and pruning. Duplicate provider callbacks must be idempotent; do not lose pending requests across worker restarts.
2. `PUT` and `DELETE` handlers with exact contract:
   `{endpointBase}/api/moysklad/vendor/1.0/apps/{appId}/{accountId}`.
   Authenticate JWT and verify appId+appUid+accountId before any state change. 10-second provider timeout.
3. Verify submitted `access` resource and read-only custom rights. Encrypt the per-install `access_token` with authenticated workspace/account binding and redact in all logs.
4. Ensure installation **does not** claim arbitrary AERA tenants; use secure owner-approved claim flow and enforce global uniqueness of provider `accountId`. Before owner has claimed it, respond with `SettingsRequired` and never schedule sync. Do not claim `Activated` prematurely.
5. Handle retries, `Resume`, `Suspend` and `Uninstall` (revoke/stop all sync); reject stale or duplicate grants with deterministic errors. Test token access fails after uninstallation.
6. Verify first read with authorized sandbox, exact row counts, pagination, denied scopes and separate provider account isolation, then independently verify UX and privacy/retention policy.
7. Only after working callbacks have been externally probed through the correct public HTTPS URL, update XML `endpointBase` and request owner permission for production release, followed by manual provider review.

**None of these acceptance gates is closed by this PR.** Retain the original draft descriptor until the Core service is deployable and explicitly authorized.
