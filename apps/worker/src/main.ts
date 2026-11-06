import { createServer } from 'node:http'
import { hostname } from 'node:os'
import {
  createPostgresDb,
  DrizzleBillingReader,
  DrizzleOnboardingReader,
  DrizzleTenantStore,
  DrizzleMoyskladReadStore,
  MoyskladReadCipher,
  type AeraDatabase,
} from '@aera/db'
import { resolveWorkspaceFreeze } from '@aera/domain'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  createFunnelEnrichmentHook,
  CredentialVault,
  IntegrationRuntime,
} from '@aera/integration-runtime'
import { loadWorkerConfig } from './config'
import { MoyskladArchiveExpiryPurger } from './moysklad-archive-expiry'
import { MoyskladOwnerConsentedBackfill } from './moysklad-archive-backfill'
import {
  DurableSyncWorker,
  scheduleDurableSyncs,
  syncableWorkspaces,
  type SyncAllowed,
} from './worker'

const config = loadWorkerConfig(process.env)
const SYNC_INTERVAL_MS = config.syncIntervalMs
const TICK_MS = 2_000
const port = config.port
const production = config.mode === 'production'

let store: TenantStore
let closeDb: (() => Promise<void>) | undefined
let allowed: SyncAllowed | undefined
let moyskladExpiryPurger: MoyskladArchiveExpiryPurger | undefined
let moyskladArchiveStore: DrizzleMoyskladReadStore | undefined
let archiveDb: AeraDatabase | undefined

if (production) {
  const pg = createPostgresDb(config.databaseUrl!)
  closeDb = pg.close
  store = new DrizzleTenantStore(pg.db)
  // GDPR/data-retention cleanup MUST run even when read-only archive ingestion is
  // disabled by its feature gate: turning a feature OFF must not preserve old PII.
  archiveDb = pg.db
  moyskladArchiveStore = new DrizzleMoyskladReadStore(
    pg.db, new MoyskladReadCipher(config.credentialsKeyBase64!),
  )
  moyskladExpiryPurger = new MoyskladArchiveExpiryPurger(moyskladArchiveStore)
  const billing = new DrizzleBillingReader(pg.db)
  const onboarding = new DrizzleOnboardingReader(pg.db)
  allowed = async (workspaceId) =>
    !(await resolveWorkspaceFreeze(workspaceId, { billing, onboarding, now: new Date() })).frozen
} else {
  store = new MemoryTenantStore()
}

const registry = createBuiltinConnectorRegistry({
  restEgress: config.restEgress,
  oauthClients: config.oauthClients,
})
const runtime = new IntegrationRuntime({
  store,
  vault: new CredentialVault(
    config.credentialsKeyBase64 ? { keyBase64: config.credentialsKeyBase64 } : {},
  ),
  resolver: registry.resolve,
  afterSuccessfulSync: createFunnelEnrichmentHook({
    restEgress: config.restEgress,
    oauthClients: config.oauthClients,
  }),
})

if (!production) {
  const { provisionDemoWorkspace } = await import('@aera/integration-runtime/demo')
  await provisionDemoWorkspace(runtime, { now: new Date() })
}

const worker = new DurableSyncWorker(runtime, 4, undefined, `${hostname()}:${process.pid}`, allowed)
const startedAt = Date.now()
// Separate from canonical analytics sync. Never run without explicit owner consent,
// an active workspace and AERA_MOYSKLAD_ARCHIVE_ENABLED=true.
const archiveBackfill = production && config.moyskladArchiveEnabled &&
  moyskladArchiveStore && archiveDb
    ? new MoyskladOwnerConsentedBackfill({
        db: archiveDb, archive: moyskladArchiveStore,
        runtime, egress: config.restEgress, ...(allowed ? { allowed } : {}),
      })
    : undefined

const logFailure = (what: string) => (error: unknown) =>
  console.error(`[worker] ${what} failed:`, error instanceof Error ? error.message : error)

setInterval(() => {
  runtime.store
    .listWorkspaceIds()
    .then((ids) => syncableWorkspaces(ids, allowed))
    .then((ids) => scheduleDurableSyncs(runtime.store, ids, Date.now(), SYNC_INTERVAL_MS))
    .catch(logFailure('scheduling'))
}, 30_000)
setInterval(() => worker.tick().catch(logFailure('tick')), TICK_MS)

// Scheduled expiry purge runs without decrypting vault credentials or reading provider data.
// One initial sweep covers restarts; periodic sweeps cover new expirations. Even when the
// API's archive feature flag is OFF, existing snapshots must not outlive owner consent.
if (moyskladExpiryPurger) {
  const purger = moyskladExpiryPurger
  void purger.tick().catch(logFailure('moysklad archive expiry purge'))
  setInterval(() => {
    void purger.tick().catch(logFailure('moysklad archive expiry purge'))
  }, 60_000)
}

if (archiveBackfill) {
  const backfill = archiveBackfill
  setInterval(() => {
    void backfill.tick().catch(logFailure('moysklad encrypted archive read-only backfill'))
  }, 60_000)
}

const server = createServer((req, res) => {
  if (req.url !== '/health') {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      status: 'ok',
      environment: production ? 'production' : 'demo',
      commitSha: config.buildSha,
      queue: 'persistent-sync-jobs',
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    }),
  )
})

server.listen(port, '127.0.0.1', () =>
  console.warn(`[worker] health on http://127.0.0.1:${port}/health`),
)

async function shutdown() {
  server.close()
  if (closeDb) await closeDb()
}

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())