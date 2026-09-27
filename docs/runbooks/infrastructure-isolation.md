# AERA infrastructure isolation audit — 2026-09-26

## Verified dedicated infrastructure

- Repository: `E:\AERA` on HOME-PC; production checkout: `/srv/aera`.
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
runtime environments, database location and container hardening. It rejects foreign infrastructure
references, remote Docker overrides, shared/external storage/network configuration, bind mounts,
host networking, public PostgreSQL, unexpected services and mismatched credentials.

These checks prevent deployment accidents; they are not an OS sandbox against an administrator
deliberately bypassing the helper. Raw Docker or manual SQL can bypass repository checks. The
`aera-deploy` account is therefore part of the trusted production boundary because Docker daemon
access is root-equivalent.

## Production secret scoping

The single source file `/etc/aera/aera.env` is root-owned, mode 0640, group-readable by
`aera-deploy`, and contains only fresh AERA credentials generated for this VPS. Compose uses it as
the source but explicitly unsets variables that each container does not require:

1. PostgreSQL receives its database password but no application encryption/auth/runtime secrets.
2. Migration receives `DATABASE_URL` but no application encryption/auth/runtime secrets.
3. API receives its DB URL, encryption key and API/auth settings, but not raw `POSTGRES_PASSWORD`
   or worker-only scheduling settings.
4. Worker receives its DB URL, encryption key and worker/egress settings, but not raw
   `POSTGRES_PASSWORD` or API-only auth/CORS settings.

Never copy Cosmoexpert secrets or an old VM environment into this file.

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
