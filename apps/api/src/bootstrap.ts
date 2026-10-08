import {
  AuthService,
  MemoryAuthStore,
  PasswordIdentityProvider,
  type AuthStore,
  type ScryptParams,
} from '@aera/auth'
import {
  createPostgresDb,
  DrizzleAuthStore,
  DrizzleTelegramDeliveryStore,
  DrizzleTelegramStore,
  DrizzleTenantStore,
  MemoryTelegramStore,
  type AeraDatabase,
} from '@aera/db'
import type { AmoTransport } from '@aera/connector-amocrm'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from '@aera/connector-rest'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
  runDueSyncJobs,
} from '@aera/integration-runtime'
import { createApp } from './app'
import { registerTelegramExperience } from './telegram-experience'
import { startTelegramNotificationScheduler } from './telegram-notifications'
import { registerTelegramRoutes, type TelegramRuntimeConfig } from './telegram'

export type BootstrapOptions = {
  now?: () => Date
  buildSha?: string
  corsOrigins?: readonly string[]
  credentialsKeyBase64?: string
  /** Defaults to the in-memory store; pass a DrizzleTenantStore to run on PostgreSQL. */
  store?: TenantStore
  authStore?: AuthStore
  /** Tests lower the password hashing cost; production always uses the default. */
  scrypt?: ScryptParams
  restEgress?: EgressPolicy
  telegram?: TelegramRuntimeConfig
  amoTransport?: AmoTransport
}

/**
 * Local/demo composition: the fictional demo workspace is provisioned through the real
 * connector pipeline, and real accounts can be registered next to it.
 */
export async function bootstrapDemoApi(options: BootstrapOptions = {}) {
  const { DEMO_CONNECTIONS, DEMO_USER_ID, DEMO_WORKSPACE_ID, provisionDemoWorkspace } =
    await import('@aera/integration-runtime/demo')
  const now = options.now ?? (() => new Date())
  const vault = new CredentialVault(
    options.credentialsKeyBase64 ? { keyBase64: options.credentialsKeyBase64 } : {},
  )
  const restEgress = options.restEgress ?? DEFAULT_EGRESS_POLICY
  const registry = createBuiltinConnectorRegistry({
    restEgress,
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
  })
  const runtime = new IntegrationRuntime({
    store: options.store ?? new MemoryTenantStore(),
    vault,
    resolver: registry.resolve,
    now,
  })
  const { dataset } = await provisionDemoWorkspace(runtime, { now: now() })
  const authStore = options.authStore ?? new MemoryAuthStore()
  await authStore.ensureUser({
    id: DEMO_USER_ID,
    email: 'demo-owner@aera.invalid',
    displayName: 'Демо-владелец',
    createdAt: now().toISOString(),
  })
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    { now, registrationOpen: true },
  )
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
  const app = createApp({
    runtime,
    auth,
    now,
    ...(options.buildSha ? { buildSha: options.buildSha } : {}),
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
    restEgress,
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
  })
  if (options.telegram) {
    registerTelegramExperience(app, options.telegram)
    registerTelegramRoutes(app, {
      runtime,
      auth,
      telegramStore: new MemoryTelegramStore(),
      config: options.telegram,
      now,
      onSyncEnqueued,
    })
  }
  return { app, runtime, auth, registry, dataset, syncIdle: () => drain }
}

export type ProductionApiConfig = {
  databaseUrl: string
  credentialsKeyBase64: string
  corsOrigins: readonly string[]
  auth: { provider: 'password'; registrationOpen: boolean }
  restEgress: EgressPolicy
}

/**
 * Production composition: PostgreSQL for tenants, identities and sessions; no demo data, no
 * demo session route, no in-process sync. apps/worker executes the durable queue.
 */
export async function bootstrapProductionApi(
  config: ProductionApiConfig,
  options: {
    now?: () => Date
    buildSha?: string
    scrypt?: ScryptParams
    telegram?: TelegramRuntimeConfig
    /** Tests inject a migrated PGlite database; otherwise DATABASE_URL is used. */
    database?: { db: AeraDatabase; close: () => Promise<void> }
  } = {},
) {
  const now = options.now ?? (() => new Date())
  const pg = options.database ?? createPostgresDb(config.databaseUrl)
  const store = new DrizzleTenantStore(pg.db)
  const authStore = new DrizzleAuthStore(pg.db)
  const registry = createBuiltinConnectorRegistry({ restEgress: config.restEgress })
  const runtime = new IntegrationRuntime({
    store,
    vault: new CredentialVault({ keyBase64: config.credentialsKeyBase64 }),
    resolver: registry.resolve,
    now,
  })
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    { now, registrationOpen: config.auth.registrationOpen },
  )
  const app = createApp({
    runtime,
    auth,
    now,
    ...(options.buildSha ? { buildSha: options.buildSha } : {}),
    // Tracking intake stays disabled in production until site keys and origin allowlists are
    // persisted; an in-memory map would silently change which sites are accepted on restart.
    trackingSites: new Map(),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
  })

  let stopTelegramNotifications: (() => void) | undefined
  if (options.telegram) {
    const telegramStore = new DrizzleTelegramStore(pg.db)
    registerTelegramExperience(app, options.telegram)
    registerTelegramRoutes(app, {
      runtime,
      auth,
      telegramStore,
      config: options.telegram,
      now,
    })
    stopTelegramNotifications = startTelegramNotificationScheduler({
      tenantStore: runtime.store,
      telegramStore,
      deliveryStore: new DrizzleTelegramDeliveryStore(pg.db),
      config: options.telegram,
      now,
    })
  }

  return {
    app,
    runtime,
    auth,
    registry,
    close: async () => {
      stopTelegramNotifications?.()
      await pg.close()
    },
  }
}
