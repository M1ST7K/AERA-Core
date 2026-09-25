# Runbook: production VPS deploy

AERA production is deployed with `deploy/production/compose.yml`. The deploy helper refuses a
dirty Git worktree, injects the exact Git SHA into the image as `AERA_BUILD_SHA`, preserves the
previous `aera-app:prod` image under a timestamped rollback tag, starts the stack, and waits until
the public API reports that exact SHA.

## Prerequisites

- Run on the VPS from a clean AERA checkout at the commit you intend to deploy.
- Docker with Compose v2 and `curl` must be installed.
- `/etc/aera/aera.env` must already contain the production database, credential-key, auth, and
  other runtime settings required by `deploy/production/compose.yml`.
- The public DNS/TLS endpoint must resolve to the VPS.

## Deploy

From a trusted Mac or other operator machine, first update the checkout on the VPS using the
existing SSH access. Then run the deploy helper inside that checkout:

```bash
git fetch origin
git checkout cursor/aera-real-product-v01
git pull --ff-only origin cursor/aera-real-product-v01
bash deploy/production/deploy.sh
```

The helper always derives the full 40-character `AERA_BUILD_SHA` from `git rev-parse HEAD`. If an
operator pre-sets `AERA_BUILD_SHA`, it must match `HEAD` exactly or the deploy is refused.
The default public verification endpoint is:

```text
https://aera-api.213-171-12-246.sslip.io/v1/health
```

Override it only when intentionally deploying another environment:

```bash
AERA_PUBLIC_HEALTH_URL=https://api.example.com/v1/health \
  bash deploy/production/deploy.sh
```

Success requires the API and worker containers to report `healthy`, plus public `status: ok` and
`commitSha` exactly equal to the deployed SHA.

## Failure and rollback safety

Before rebuilding, the helper tags the previous `aera-app:prod` image as
`aera-app:rollback-<UTC timestamp>`. It deliberately does **not** automatically restore that image
after a failed health check because the migration step may already have changed the database schema.

On failure:

1. Inspect `docker compose -f deploy/production/compose.yml ps` and service logs.
2. Check migration/schema compatibility before restoring an older image.
3. If rollback is safe, retag the preserved rollback image as `aera-app:prod` and recreate only
   the application services.
4. Re-check both internal service health and the public `/v1/health` response.

Never claim a deploy complete until the public health payload reports the expected `commitSha`.
