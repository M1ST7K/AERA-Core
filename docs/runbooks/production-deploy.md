# Runbook: production VPS deploy

Deployment is BLOCKED until a dedicated AERA VPS has been provisioned and verified.
See [isolation audit and provisioning checklist](infrastructure-isolation.md).
Never use Cosmoexpert servers, SSH identities, accounts, environments, databases, networks or volumes.
The legacy server is denied, including its sslip hostname. There is no default production endpoint.

## Prerequisites

- Dedicated AERA-only VPS, `aera-deploy` account and clean checkout at `/srv/aera`.
- Node.js 22+, Git, Docker Compose v2 and curl installed on that VPS.
- Provider-console verification of VPS identity and exclusivity, followed by root-owned,
  non-group/world-writable `/etc/aera/isolation.json` completed from
  `deploy/production/isolation.example.json`. The template deliberately fails validation.
- Fresh `/etc/aera/aera.env`, no shared/copied secrets. Set `AERA_ENV=production`,
  `POSTGRES_PASSWORD` to a new random password of at least 32 characters and
  `DATABASE_URL=postgresql://aera:<URL_ENCODED_NEW_PASSWORD>@db:5432/aera`.
  Include the fresh runtime vault/auth settings described in `.env.example`.
- Dedicated DNS/TLS: API origin resolves exclusively to the VPS public IPv4 on a local interface.
  Configure nginx for `aera-api.5-23-54-14.sslip.io` only after verifying that public DNS resolves exclusively to the dedicated AERA VPS IPv4 `5.23.54.14`.
- AERA-only SSH public key installed, server host fingerprint verified out of band.

## Supported deployment command

As `aera-deploy`, inside the clean `/srv/aera` checkout at the reviewed commit:

```bash
bash deploy/production/deploy.sh
```

The helper validates isolation BEFORE tagging, building, starting containers or running migrations.
It pins the local Docker socket, fixed Compose file and project, and disables Compose dotenv loading.
Remote Docker contexts and Compose overrides are rejected. All application DB URLs must reference
only the dedicated `db` container, database/user `aera`, without connection-option overrides.
Do not run raw `docker compose up`, migration commands, or alternative deploy scripts in production;
those bypass this deployment boundary.

The helper derives `AERA_BUILD_SHA` from Git HEAD and rejects mismatches. It preserves the previous
image under a timestamped rollback tag. Success requires healthy API/worker and public
`/v1/health` reporting the exact SHA. The health URL comes from the verified identity record.

## Failure

Isolation failure stops the helper with a generic message so Docker environment secrets cannot leak.
Inspect identity, DNS, account, env and resolved Compose locally without publishing credentials.
If deployment fails after migrations, assess schema compatibility before using the preserved image;
never automatically roll back application code across unknown schema changes.

## Current status

Only local guardrails, tests, templates and a new Windows SSH identity are prepared.
No dedicated VPS has been verified and nothing was deployed. Existing applications and server-side
resources were not modified. See the audit for evidence and required provisioning information.
