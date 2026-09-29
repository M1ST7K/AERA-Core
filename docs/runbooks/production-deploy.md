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
  `infra/isolation/isolation.example.json`. The template deliberately fails validation.
- Fresh `/etc/aera/aera.env`, generated only for this VPS, root-owned and mode 0640 with group
  `aera-deploy`. Set `AERA_ENV=production`, a new `POSTGRES_PASSWORD` of at least 32
  characters, the matching `DATABASE_URL=postgresql://aera:<PASSWORD>@db:5432/aera`, and fresh
  runtime/auth secrets described in `.env.example`. In particular, generate independent
  `AERA_CREDENTIALS_KEY`, `AERA_SECURITY_HASH_KEY`, and `AERA_WEB_PROXY_KEY` values; never
  reuse one key across encryption, fingerprinting, or the website-to-core trust boundary. Configure transactional auth email with
  `AERA_AUTH_EMAIL_PROVIDER=resend`, `AERA_RESEND_API_KEY`, `AERA_AUTH_EMAIL_FROM`, and the
  public HTTPS AERA origin in `AERA_PUBLIC_APP_URL`. Compose explicitly removes variables that
  each service does not need before creating containers.
- Dedicated DNS/TLS: API origin resolves exclusively to the VPS public IPv4 on a local interface.
  Configure nginx for `aera-api.5-23-54-14.sslip.io` only after verifying that public DNS resolves
  exclusively to the dedicated AERA VPS IPv4 `5.23.54.14`.
- AERA-only SSH public key installed, server host fingerprint verified out of band.

## Supported deployment command

As `aera-deploy`, inside the clean `/srv/aera` checkout at the reviewed commit:

```bash
bash infra/deploy/deploy.sh
```

The helper validates isolation BEFORE tagging, building, starting containers or running migrations.
It pins the local Docker socket, fixed Compose file and project, and disables Compose dotenv loading.
Remote Docker contexts and Compose overrides are rejected. All application DB URLs must reference
only the dedicated `db` container, database/user `aera`, without connection-option overrides.
The isolation guard also requires service-scoped runtime environments and least-privilege controls:
read-only root filesystems, all Linux capabilities dropped, no-new-privileges and a PID limit for
application containers. Do not run raw `docker compose up`, migration commands, or alternative
deploy scripts in production; those bypass this deployment boundary.

The helper derives `AERA_BUILD_SHA` from Git HEAD and rejects mismatches. It preserves the previous
image under a timestamped rollback tag. Success requires healthy API/worker and public
`/v1/health` reporting the exact SHA. The health URL comes from the verified identity record.

## Failure

Isolation failure stops the helper with a generic message so Docker environment secrets cannot leak.
Inspect identity, DNS, account, env and resolved Compose locally without publishing credentials.
If deployment fails after migrations, assess schema compatibility before using the preserved image;
never automatically roll back application code across unknown schema changes.

## Current status

The dedicated AERA Timeweb VPS is provisioned and production is live at
`https://aera-api.5-23-54-14.sslip.io`. The guarded deployment runs on the dedicated
`aera-production` network/volume with PostgreSQL, API and worker health checks. Desktop releases
are built against that HTTPS origin.
