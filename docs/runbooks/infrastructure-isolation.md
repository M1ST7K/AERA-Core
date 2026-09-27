# AERA infrastructure isolation audit — 2026-09-26

## Verified dedicated infrastructure

- Repository: `E:\\AERA` on HOME-PC; production checkout: `/srv/aera`.
- Dedicated Timeweb Cloud server ID `9205569`, IPv4 `5.23.54.14`, hostname `spb-3-vm-wj2p`.
- Production API origin: `https://aera-api.5-23-54-14.sslip.io`; TLS is terminated by nginx.
- Dedicated system account: `aera-deploy`; production Docker project: `aera-production`.
- PostgreSQL uses dedicated network `aera-production_aera` and volume
  `aera-production_aera_pgdata`; port 5432 is not published to the host.
- API is published only to host loopback `127.0.0.1:8787` and exposed publicly through nginx.
- Cosmoexpert names and the historical IP `213.171.12.246` are explicitly rejected by the
  deployment isolation guard.

## Isolation boundary

The supported deploy helper fails closed before Docker mutations, migrations and HTTP checks. It
verifies a root-owned VPS identity record, OS machine-id, local IPv4, dedicated system account/path,
DNS, local Docker socket, container inventory, resolved Compose configuration, service-scoped
secrets, database location and container hardening. It rejects foreign infrastructure references,
remote Docker overrides, shared/external storage/network configuration, bind mounts, host networking,
public PostgreSQL, unexpected services and mismatched credentials.

These checks prevent deployment accidents; they are not an OS sandbox against an administrator
deliberately bypassing the helper. Raw Docker or manual SQL can bypass repository checks. The
`aera-deploy` account is therefore part of the trusted production boundary because Docker daemon
access is root-equivalent.

## Production secret scoping

Provision four root-owned, 0640 files under `/etc/aera`, group-readable only by `aera-deploy`:

1. `db.env`: only `POSTGRES_PASSWORD`.
2. `migrate.env`: only `DATABASE_URL`.
3. `api.env`: API/runtime settings, `DATABASE_URL`, and `AERA_CREDENTIALS_KEY`.
4. `worker.env`: worker/runtime settings, `DATABASE_URL`, and `AERA_CREDENTIALS_KEY`.

Do not provide PostgreSQL with the application encryption key or authentication configuration. Do
not provide the migration container with runtime/auth secrets, and do not provide the worker with
API-only authentication/CORS configuration. Generate all production credentials specifically for
this VPS; never copy Cosmoexpert secrets or an old VM environment.

## Runtime hardening

API, worker and migration containers must run with a read-only root filesystem, `cap_drop: ALL`,
`no-new-privileges`, a bounded PID count and a writable `/tmp` tmpfs only. API/worker images run
as the non-root `node` user. JSON logs are size-rotated. The database remains internal-only and has
a PID bound plus rotated logs.

## Verification

`pnpm test:deploy-contract` covers isolation configuration and rejection cases. The production
deploy additionally checks the exact Git SHA and requires healthy API/worker plus a public health
response reporting the same commit. Security verification should include API auth/authorization,
CORS, TLS/headers, dependency audits, secret scanning and container/IaC scanning before releases.
