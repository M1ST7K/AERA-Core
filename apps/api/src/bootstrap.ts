import {
  AuthService,
  MemoryAuthStore,
  PasswordIdentityProvider,
  type AuthStore,
  type ScryptParams,
  type VerificationMailer,
} from '@aera/auth'
import { createPostgresDb, DrizzleAuthStore, DrizzleTenantStore, type AeraDatabase } from '@aera/db'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from '@aera/connector-rest'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
  runDueSyncJobs,
} from '@aera/integration-runtime'
import { createApp } from './app'
import { ConsoleVerificationMailer, ResendVerificationMailer } from './email'
import { registerEmailVerificationRoutes } from './email-verification'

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
  verificationMailer?: VerificationMailer
  localVerificationUrl?: string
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
  const registry = createBuiltinConnectorRegistry({ restEgress })
  const runtime = new IntegrationRuntime({
    store: options.store ?? new MemoryTenantStore(),
    vault,
    resolver: registry.resolve,
    now,
  })
  const { dataset } = await provisionDemoWorkspace(runtime, { now: now() })
  const authStore = options.authStore ?? new MemoryAuthStore()
  const seededAt = now().toISOString()
  await authStore.ensureUser({
    id: DEMO_USER_ID,
    email: 'demo-owner@aera.invalid',
    displayName: 'Демо-владелец',
    createdAt: seededAt,
    emailVerifiedAt: seededAt,
  })
  const verificationMailer =
    options.verificationMailer ??
    new ConsoleVerificationMailer({
      from: 'AERA local <noreply@localhost>',
      verifyUrl: options.localVerificationUrl ?? 'http://localhost:3000/verify-email',
    })
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    { now, registrationOpen: true, verificationMailer },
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
  })
  registerEmailVerificationRoutes(app, { auth, now })
  return { app, runtime, auth, registry, dataset, syncIdle: () => drain }
}

export type ProductionApiConfig = {
  databaseUrl: string
  credentialsKeyBase64: string
  corsOrigins: readonly string[]
  auth: { provider: 'password'; registrationOpen: boolean }
  /** loadApiConfig always supplies this in real production; optional only for injected test composition. */
  email?: { provider: 'resend'; apiKey: string; from: string; verifyUrl: string }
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
    verificationMailer?: VerificationMailer
    /** Tests inject a migrated PGlite database; otherwise DATABASE_URL is used. */
    database?: { db: AeraDatabase; close: () => Promise<void> }
  } = {},
) {
  // Real production composition may never silently fall back to auto-verifying registrations.
  // Injected databases are test composition and may omit email config for legacy test coverage.
  if (!options.database && !options.verificationMailer && !config.email) {
    throw new Error('Production email verification transport is required')
  }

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
  const verificationMailer =
    options.verificationMailer ??
    (config.email
      ? new ResendVerificationMailer({
          apiKey: config.email.apiKey,
          from: config.email.from,
          verifyUrl: config.email.verifyUrl,
        })
      : undefined)
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    {
      now,
      registrationOpen: config.auth.registrationOpen,
      ...(verificationMailer ? { verificationMailer } : {}),
    },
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
  registerEmailVerificationRoutes(app, { auth, now })
  return { app, runtime, auth, registry, close: pg.close }
}
