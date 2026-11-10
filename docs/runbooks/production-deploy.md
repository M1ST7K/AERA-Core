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
  runtime/auth secrets described in `.env.example`. Compose explicitly removes variables that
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

## OAuth applications

`~/.config/aera/runtime.env` (mode 600) always carries `AERA_OAUTH_STATE_SECRET` and the Google
Analytics client. Every other OAuth application (amoCRM, Kommo, Bitrix24, Yandex Direct, Yandex Metrica,
VK Ads, Google Ads, HubSpot, Pipedrive, Zendesk Sell, Keap, Ecwid, Meta Ads, Airtable, Shopify, Planfix, Intercom) is optional: add its
`<PREFIX>_CLIENT_ID`, `_CLIENT_SECRET` and `_REDIRECT_URI` together, plus
`GOOGLE_ADS_DEVELOPER_TOKEN` for Google Ads. The helper copies complete sets to the API and worker,
names the enabled clients in its log, and stops before any Docker call on a partial set. The site
shows a provider's "Connect" button once Core reports it configured.

For a confidential Planfix pilot app, the owner enters the public client ID in a trusted
interactive SSH session as `aera-deploy` from `/srv/aera` using
`python3 infra/deploy/provision_oauth_credentials.py planfix '<client_id>'`.
The script prompts for the secret without echo and atomically writes
`/home/aera-deploy/.config/aera/runtime.env` (mode 0600), along with the exact redirect
`https://aera-platform.ru/api/connect/callback/planfix`. Never paste the secret into
GitHub, Obsidian, shell arguments, chat or logs. This does not deploy the application
and does not make an account-owned pilot app available to unrelated customers.

WooCommerce needs no application: set `WOOCOMMERCE_CALLBACK_URL`
(`https://<api host>/v1/sources/oauth/woocommerce/keys`) and `WOOCOMMERCE_RETURN_URL`
(`https://<site>/api/connect/callback/woocommerce`) together. They reach the API only. The store
posts a read-only key to the callback after the owner approves AERA in WooCommerce.

For Intercom, the owner enters the Client ID via trusted interactive SSH as `aera-deploy`:
`cd /srv/aera && python3 infra/deploy/provision_oauth_credentials.py intercom
'<client_id>'`. The secret prompt is hidden; the protected file
`/home/aera-deploy/.config/aera/runtime.env` is mode 0600. The script supplies exact redirect
`https://aera-platform.ru/api/connect/callback/intercom`; the deploy helper
forwards only a complete `INTERCOM_*` triplet to API and worker. This does not deploy.
Never send credentials via chat, GitHub or Obsidian. Intercom read-only
contacts requires "Read and list users and companies"; verification of the
workspace identity at GET /me additionally requires "Read admins".
Select the correct authorization and API region for every customer.
Intercom does not document a refresh token for this integration; a rejected
access-only grant requires renewed consent. An Intercom DEV app is not a
reviewed public app.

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
