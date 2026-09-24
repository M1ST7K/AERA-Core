# Security overview

| Concern                | Control                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider credentials   | Server-side only. AES-256-GCM `CredentialVault`, AAD = `workspaceId:connectionId`, key from KMS/env (`AERA_CREDENTIALS_KEY`). Never returned by any API.            |
| Desktop                | No provider tokens and no business logic. Session token in memory only (not `localStorage`). Tauri capabilities: `core:app:allow-version` only. Strict CSP.         |
| Tenancy                | Workspace-bound repositories; membership resolved from the session; cross-workspace writes rejected; unknown or foreign workspace → `404`.                          |
| Webhooks               | HMAC-SHA256 over the raw body plus timestamp, 300 s window, constant-time compare.                                                                                  |
| Tracking intake        | Public, CORS `*` without credentials, 50 events per batch, per-site rate limit, strict event validation; query strings and referrer paths are stripped client-side. |
| API hardening          | Origin allow-list CORS, `secure-headers`, 256 KB body limit, request ids, no internal error details in responses.                                                   |
| Audit                  | Append-only `audit_log` (DB trigger). Connection, mapping and authority changes are audited.                                                                        |
| Idempotency            | DB unique constraints on raw deduplication keys and on external references.                                                                                         |
| Supply chain / release | Signing keys only as CI secrets; unsigned builds cannot be released (ADR-012); `.gitignore` blocks key files.                                                       |
| Tests                  | `acceptance.test.ts` (security section), `app.test.ts` (auth, tenancy, CORS, leak checks), CI grep of client bundles for secret-like strings.                       |
