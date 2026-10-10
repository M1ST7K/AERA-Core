import { randomUUID } from 'node:crypto'
import { BillingService, memoryBillingRepository, unconfiguredBillingProvider } from '@aera/billing'
import { DrizzleBillingRepository, createPostgresDb, DrizzleTenantStore } from '@aera/db'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  DEMO_CONNECTIONS,
  DEMO_USER_ID,
  DEMO_WORKSPACE_ID,
  IntegrationRuntime,
  provisionDemoWorkspace,
  runDueSyncJobs,
} from '@aera/integration-runtime'
import { emptyBillingAccount } from '@aera/domain'
import { createApp } from './app'
import { SessionStore } from './sessions'

export type BootstrapOptions = {
  now?: () => Date
  corsOrigins?: readonly string[]
  credentialsKeyBase64?: string
  /** Defaults to the in-memory store; pass a DrizzleTenantStore to run on PostgreSQL. */
  store?: TenantStore
}

/**
 * Local/demo composition: the fictional demo workspace is provisioned through the real
 * connector pipeline into the given tenant store (in-memory or PostgreSQL).
 */
export async function bootstrapDemoApi(options: BootstrapOptions = {}) {
  const now = options.now ?? (() => new Date())
  const vault = new CredentialVault(
    options.credentialsKeyBase64 ? { keyBase64: options.credentialsKeyBase64 } : {},
  )
  const runtime = new IntegrationRuntime({
    store: options.store ?? new MemoryTenantStore(),
    vault,
    now,
  })
  const { dataset } = await provisionDemoWorkspace(runtime, { now: now() })
  const sessions = new SessionStore(now)
  // The demo has no separate worker process: queued jobs run in-process, one drain at a time.
  let drain: Promise<unknown> = Promise.resolve()
  const onSyncEnqueued = (workspaceId: string) => {
    drain = drain
      .then(async () =>
        runDueSyncJobs(runtime, await runtime.store.forWorkspace(workspaceId), {
          limit: 4,
          now,
        }),
      )
      .catch((error: unknown) =>
        console.error('[api] demo sync failed:', error instanceof Error ? error.message : error),
      )
  }
  const billingRepo = memoryBillingRepository()
  await billingRepo.saveAccount({
    ...emptyBillingAccount(DEMO_WORKSPACE_ID, now()),
    exempt: true,
    status: 'active',
    planId: null,
    interval: null,
  })
  const billing = new BillingService(billingRepo, unconfiguredBillingProvider, {
    event: () => randomUUID(),
    invoice: () => randomUUID(),
  })
  const app = createApp({
    runtime,
    now,
    sessions,
    users: new Map([[DEMO_USER_ID, { displayName: 'Демо-владелец' }]]),
    trackingSites: new Map([
      [
        dataset.siteKey,
        {
          workspaceId: DEMO_WORKSPACE_ID,
          connectionId: DEMO_CONNECTIONS.tracking,
          allowedOrigins: ['https://client-site.example'],
        },
      ],
    ]),
    corsOrigins: options.corsOrigins ?? [],
    demoUserId: DEMO_USER_ID,
    onSyncEnqueued,
    billing,
  })
  return { app, runtime, sessions, dataset, syncIdle: () => drain }
}

export async function bootstrapProductionApi(options: {
  databaseUrl: string
  credentialsKeyBase64: string
  corsOrigins: readonly string[]
  now?: () => Date
}) {
  const now = options.now ?? (() => new Date())
  const pg = createPostgresDb(options.databaseUrl)
  const store = new DrizzleTenantStore(pg.db)
  const registry = createBuiltinConnectorRegistry()
  const runtime = new IntegrationRuntime({
    store,
    vault: new CredentialVault({ keyBase64: options.credentialsKeyBase64 }),
    resolver: registry.resolve,
    now,
  })
  const sessions = new SessionStore(now)
  const billing = new BillingService(
    new DrizzleBillingRepository(pg.db),
    unconfiguredBillingProvider,
    { event: () => randomUUID(), invoice: () => randomUUID() },
  )
  const app = createApp({
    runtime,
    now,
    sessions,
    users: new Map(),
    // Tracking intake stays disabled in production until site keys and origin allowlists are
    // persisted; an in-memory map would silently change which sites are accepted on restart.
    trackingSites: new Map(),
    corsOrigins: options.corsOrigins,
    billing,
  })
  return { app, runtime, sessions, registry, close: pg.close }
}
