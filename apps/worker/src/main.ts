import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { hostname } from 'node:os'
import { BillingFoundationService } from '@aera/billing'
import {
  createPostgresDb,
  desktopAuthorizationCodes,
  DrizzleAuthStore,
  DrizzleBillingRepository,
  DrizzleNotificationRepository,
  DrizzlePaymentRepository,
  DrizzleTenantStore,
} from '@aera/db'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  NotificationDeliveryWorker,
  NotificationService,
  ResendNotificationEmailDelivery,
} from '@aera/notifications'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
} from '@aera/integration-runtime'
import { loadWorkerConfig } from './config'
import { createWorkerHealthHandler } from './health'
import { ProductNotificationScanner } from './notifications'
import { DurableSyncWorker, scheduleDurableSyncs } from './worker'

const config = loadWorkerConfig(process.env)
const SYNC_INTERVAL_MS = config.syncIntervalMs
const TICK_MS = 2_000
const port = config.port
const production = config.mode === 'production'

let store: TenantStore
let closeDb: (() => Promise<void>) | undefined
let readiness: (() => Promise<void>) | undefined
let scanNotifications: (() => Promise<number>) | undefined
let deliverNotifications: (() => Promise<number>) | undefined

if (production) {
  const pg = createPostgresDb(config.databaseUrl!)
  closeDb = pg.close
  store = new DrizzleTenantStore(pg.db)
  readiness = async () => {
    // Read the newest protocol table so readiness proves both connectivity and current migrations.
    await pg.db.select({ id: desktopAuthorizationCodes.id }).from(desktopAuthorizationCodes).limit(1)
  }

  const authStore = new DrizzleAuthStore(pg.db)
  const billing = new BillingFoundationService(new DrizzleBillingRepository(pg.db), {
    subscription: () => `sub_${randomUUID()}`,
    slot: () => `slot_${randomUUID()}`,
  })
  const paymentRepo = new DrizzlePaymentRepository(pg.db)
  const notificationRepo = new DrizzleNotificationRepository(pg.db)
  const notifications = new NotificationService(notificationRepo)
  const scanner = new ProductNotificationScanner(
    notifications,
    store,
    authStore,
    billing,
    paymentRepo,
  )

  const emailConfig = config.notificationEmail
  if (!emailConfig) throw new Error('Notification email delivery is required in production')
  const deliveryWorker = new NotificationDeliveryWorker(
    notificationRepo,
    {
      async get(userId) {
        const user = await authStore.getUser(userId)
        return user
          ? {
              email: user.email,
              firstName: user.firstName,
              active: user.status === 'ACTIVE' && !user.disabledAt,
            }
          : null
      },
    },
    new ResendNotificationEmailDelivery(emailConfig),
    {
      workerId: `notifications:${hostname()}:${process.pid}:${randomUUID()}`,
    },
  )
  scanNotifications = () => scanner.tick()
  deliverNotifications = () => deliveryWorker.tick(25)
} else {
  store = new MemoryTenantStore()
}

const registry = createBuiltinConnectorRegistry({ restEgress: config.restEgress })
const runtime = new IntegrationRuntime({
  store,
  vault: new CredentialVault(
    config.credentialsKeyBase64 ? { keyBase64: config.credentialsKeyBase64 } : {},
  ),
  resolver: registry.resolve,
})

if (!production) {
  const { provisionDemoWorkspace } = await import('@aera/integration-runtime/demo')
  await provisionDemoWorkspace(runtime, { now: new Date() })
}

const worker = new DurableSyncWorker(runtime, 4, undefined, `${hostname()}:${process.pid}`)
const startedAt = Date.now()

const logFailure = (what: string) => (error: unknown) =>
  console.error(`[worker] ${what} failed:`, error instanceof Error ? error.message : error)

if (scanNotifications && deliverNotifications) {
  // Drain persisted work immediately after restart; leases make concurrent workers safe.
  void scanNotifications().catch(logFailure('notification scan'))
  void deliverNotifications().catch(logFailure('notification delivery'))
  setInterval(() => {
    void scanNotifications?.().catch(logFailure('notification scan'))
  }, 60_000)
  setInterval(() => {
    void deliverNotifications?.().catch(logFailure('notification delivery'))
  }, 5_000)
}

setInterval(() => {
  runtime.store
    .listWorkspaceIds()
    .then((ids) => scheduleDurableSyncs(runtime.store, ids, Date.now(), SYNC_INTERVAL_MS))
    .catch(logFailure('scheduling'))
}, 30_000)
setInterval(() => worker.tick().catch(logFailure('tick')), TICK_MS)

const server = createServer(
  createWorkerHealthHandler({
    production,
    commitSha: config.buildSha ?? null,
    startedAt,
    ...(readiness ? { readiness } : {}),
  }),
)

server.listen(port, '127.0.0.1', () =>
  console.warn(
    `[worker] health on http://127.0.0.1:${port}/health/live and http://127.0.0.1:${port}/health/ready`,
  ),
)

async function shutdown() {
  server.close()
  if (closeDb) await closeDb()
}

process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
