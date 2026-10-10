import { randomUUID } from 'node:crypto'
import { BillingService, unconfiguredBillingProvider } from '@aera/billing'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { createPostgresDb, DrizzleBillingRepository, DrizzleTenantStore } from '@aera/db'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
  provisionDemoWorkspace,
} from '@aera/integration-runtime'
import { DurableSyncWorker, scheduleDurableSyncs } from './worker'

const SYNC_INTERVAL_MS = Number(process.env['AERA_SYNC_INTERVAL_MS'] ?? 5 * 60_000)
const TICK_MS = 2_000
const port = Number(process.env['AERA_WORKER_PORT'] ?? 8788)
const environment = process.env['AERA_ENV'] ?? 'local'
if (!['production', 'local', 'development', 'test'].includes(environment))
  throw new Error(`Unknown AERA_ENV "${environment}"; refusing to start with demo data`)
const production = environment === 'production'

let store: TenantStore
let closeDb: (() => Promise<void>) | undefined
let billing: BillingService | undefined

if (production) {
  const databaseUrl = process.env['DATABASE_URL']
  const credentialsKey = process.env['AERA_CREDENTIALS_KEY']
  if (!databaseUrl) throw new Error('DATABASE_URL is required in production')
  if (!credentialsKey) throw new Error('AERA_CREDENTIALS_KEY is required in production')
  const pg = createPostgresDb(databaseUrl)
  closeDb = pg.close
  store = new DrizzleTenantStore(pg.db)
  billing = new BillingService(new DrizzleBillingRepository(pg.db), unconfiguredBillingProvider, {
    event: () => randomUUID(),
    invoice: () => randomUUID(),
  })
} else {
  store = new MemoryTenantStore()
}

const credentialsKey = process.env['AERA_CREDENTIALS_KEY']
const registry = createBuiltinConnectorRegistry()
const runtime = new IntegrationRuntime({
  store,
  vault: new CredentialVault(credentialsKey ? { keyBase64: credentialsKey } : {}),
  resolver: registry.resolve,
})

if (!production) await provisionDemoWorkspace(runtime, { now: new Date() })

const worker = new DurableSyncWorker(runtime, 4, undefined, `${hostname()}:${process.pid}`)
const startedAt = Date.now()

const logFailure = (what: string) => (error: unknown) =>
  console.error(`[worker] ${what} failed:`, error instanceof Error ? error.message : error)

setInterval(() => {
  runtime.store
    .listWorkspaceIds()
    .then((ids) => scheduleDurableSyncs(runtime.store, ids, Date.now(), SYNC_INTERVAL_MS, billing))
    .catch(logFailure('scheduling'))
}, 30_000)
setInterval(() => worker.tick().catch(logFailure('tick')), TICK_MS)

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
