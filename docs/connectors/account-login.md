# Automatic connection through official account authentication

Core #404, first provider: MoySklad. This is account authentication over the documented JSON API Basic Auth protocol, not OAuth or marketplace installation.

`POST /v1/workspaces/:workspaceId/sources/presets/moysklad/login` accepts `values.login`, `values.password` and optional preset values such as currency. The server validates required values, probes the existing fixed provider resources, encrypts credentials in the tenant-bound vault, creates the source and queues initial sync. The response contains source/job metadata, never the login or password. The browser follows the existing Smart Connect attempt and source health; authorization alone is not completed import.

The legacy token route remains available. No call is made to `/security/token`: that API revokes the user's previous tokens. Passwords preserve significant whitespace. Credentials remain encrypted for scheduled Basic-auth reads; this is disclosed before sign-in. Use an account with read permissions. AERA does not bypass provider API restrictions, SSO, MFA or missing rights.

Official contract: https://dev.moysklad.ru/doc/api/remap/1.2/ — Authentication. Basic Auth and Bearer are both documented. No provider application or runtime app secret is required for this mode.

Scope: only explicitly reviewed presets may declare `accountLogin`. This does not enable automatic authorization for every catalog entry. Live-account acceptance, data completeness and production deployment remain separate from transport-backed tests.
