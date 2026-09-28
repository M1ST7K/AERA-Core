import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { createPostgresDb, DrizzleTenantStore } from '@aera/db'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
} from '@aera/integration-runtime'
import { TelemetryRegistry } from '@aera/telemetry'
import { loadWorkerConfig } from './config'
import {
  collectWorkerTelemetry,
  DurableSyncWorker,
  recordCredentialRefreshTelemetry,
  runRetention,
  scheduleDurableSyncs,
} from './worker'

const config = loadWorkerConfig(process.env)
const SYNC_INTERVAL_MS = config.syncIntervalMs
const TICK_MS = 2_000
const RETENTION_INTERVAL_MS = 6 * 60 * 60_000
const TELEMETRY_INTERVAL_MS = 30_000
const port = config.port
const production = config.mode === 'production'
const telemetry = new TelemetryRegistry()

let store: TenantStore
let closeDb: (() => Promise<void>) | undefined

if (production) {
  const pg = createPostgresDb(config.databaseUrl!)
  closeDb = pg.close
  store = new DrizzleTenantStore(pg.db)
} else {
  store = new MemoryTenantStore()
}

const registry = createBuiltinConnectorRegistry({
  restEgress: config.restEgress,
  ...(config.hubSpotOAuth ? { hubSpotOAuth: config.hubSpotOAuth } : {}),
  ...(config.yandexDirectOAuth ? { yandexDirectOAuth: config.yandexDirectOAuth } : {}),
})
const runtime = new IntegrationRuntime({
  store,
  vault: new CredentialVault(
    config.credentialsKeyBase64 ? { keyBase64: config.credentialsKeyBase64 } : {},
  ),
  resolver: registry.resolve,
  providerResolver: registry.definition,
  onCredentialRefresh: (event) => recordCredentialRefreshTelemetry(telemetry, event),
})

if (!production) {
  const { provisionDemoWorkspace } = await import('@aera/integration-runtime/demo')
  await provisionDemoWorkspace(runtime, { now: new Date() })
}

const worker = new DurableSyncWorker(
  runtime,
  4,
  undefined,
  `${hostname()}:${process.pid}`,
  telemetry,
)
const startedAt = Date.now()

const logFailure = (what: string) => (error: unknown) =>
  console.error(`[worker] ${what} failed:`, error instanceof Error ? error.message : error)

const collectTelemetry = () =>
  collectWorkerTelemetry(store, telemetry, new Date()).catch(logFailure('telemetry collection'))

setInterval(() => {
  runtime.store
    .listWorkspaceIds()
    .then((ids) => scheduleDurableSyncs(runtime.store, ids, Date.now(), SYNC_INTERVAL_MS))
    .catch(logFailure('scheduling'))
}, 30_000)
setInterval(() => worker.tick().catch(logFailure('tick')), TICK_MS)
void runRetention(store, new Date()).catch(logFailure('retention'))
setInterval(() => {
  void runRetention(store, new Date()).catch(logFailure('retention'))
}, RETENTION_INTERVAL_MS)
void collectTelemetry()
setInterval(() => void collectTelemetry(), TELEMETRY_INTERVAL_MS)

function telemetryAuthorized(header: string | undefined): boolean {
  if (!config.telemetryToken || !header?.startsWith('Bearer ')) return false
  const actual = Buffer.from(header.slice('Bearer '.length))
  const expected = Buffer.from(config.telemetryToken)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

const server = createServer((req, res) => {
  if (req.url === '/health') {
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
    return
  }

  if (req.url === '/metrics' || req.url === '/traces') {
    if (!config.telemetryToken) {
      res.writeHead(404).end()
      return
    }
    if (!telemetryAuthorized(req.headers.authorization)) {
      res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: 'UNAUTHENTICATED' }))
      return
    }
    if (req.url === '/metrics') {
      res.writeHead(200, {
        'content-type': 'text/plain; version=0.0.4; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(telemetry.renderPrometheus())
      return
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ spans: telemetry.snapshot().recentSpans }))
    return
  }

  res.writeHead(404).end()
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
