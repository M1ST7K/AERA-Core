# ADR-014: Rotating desktop sessions behind a vendor-neutral auth boundary

- Status: Accepted
- Date: 2026-09-24

## Context

Demo session bootstrap is not a production login. The desktop needs a restart-safe session
without embedding an OAuth client secret or storing tokens in `localStorage`.

## Decision

- `@aera/auth` is a vendor-neutral boundary. v0.1 ships a password adapter (scrypt hashes).
  OAuth/OIDC adapters can replace it without changing domain types.
- Access tokens are short-lived (15 minutes) and live **only in desktop process memory**.
- Refresh tokens rotate (30-day idle, 90-day absolute). Replay of a used refresh token revokes
  the session family. Hashes are stored in Postgres; plaintext never logs.
- The desktop persists only the current refresh token in the OS credential store (ADR-001).
- Production composition fails closed if database, encryption key or auth configuration is missing.
  There is no demo user in production.

## Consequences

- Logout and revocation have a real UI path. A dead API does not wipe the stored refresh token.
- Identity vendors stay out of domain and connector code.
