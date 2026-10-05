import { randomUUID } from 'node:crypto'
import {
  BillingFoundationService,
  canonicalMemoryBillingRepository,
  memoryPaymentRepository,
  type PaymentProvider,
  unconfiguredPaymentProvider,
} from '@aera/billing'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from '@aera/connector-rest'
import { EntitlementService, MemoryEntitlementRepository } from '@aera/entitlements'
import {
  AuthService,
  DesktopAuthorizationService,
  type AuthDelivery,
  MemoryAuthDelivery,
  MemoryAuthStore,
  MemoryDesktopAuthorizationRepository,
  PasswordIdentityProvider,
  type AuthStore,
  type ScryptParams,
} from '@aera/auth'
import {
  createPostgresDb,
  desktopAuthorizationCodes,
  DrizzleAuthStore,
  DrizzleBillingRepository,
  DrizzleDesktopAuthorizationRepository,
  DrizzleEntitlementRepository,
  DrizzleNotificationRepository,
  DrizzlePaymentRepository,
  DrizzleWorkspaceLifecycleStore,
  LifecycleDrizzleTenantStore,
  type AeraDatabase,
} from '@aera/db'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import { MemoryNotificationRepository, NotificationService } from '@aera/notifications'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
  runDueSyncJobs,
} from '@aera/integration-runtime'
import { createApp } from './app'
import {
  ResendAuthDelivery,
  ResendWorkspaceInvitationDelivery,
  type ResendAuthDeliveryConfig,
} from './auth-delivery'
import { registerDesktopAuthRoutes } from './desktop-auth'
import { registerHealthRoutes } from './health'
import { LifecycleSafePaymentService } from './lifecycle-safe-payments'
import {
  MemoryWorkspaceInvitationDelivery,
  type WorkspaceInvitationDelivery,
} from './team-delivery'
import { registerWorkspaceLifecycleRoutes } from './workspace-lifecycle'

export type BootstrapOptions = {
  now?: () => Date
  buildSha?: string
  corsOrigins?: readonly string[]
  credentialsKeyBase64?: string
  securityHashKeyBase64?: string
  /** Defaults to the in-memory store; pass a DrizzleTenantStore to run on PostgreSQL. */
  store?: TenantStore
  authStore?: AuthStore
  /** Tests lower the password hashing cost; production always uses the default. */
  scrypt?: ScryptParams
  restEgress?: EgressPolicy
  authDelivery?: AuthDelivery
  teamDelivery?: WorkspaceInvitationDelivery
  paymentProvider?: PaymentProvider
  billingResultUrl?: string
}

function securityNotificationHook(notifications: NotificationService) {
  return async (event: import('@aera/auth').AuthSecurityEvent): Promise<void> => {
    const copy: Record<
      import('@aera/auth').AuthSecurityEvent['type'],
      { title: string; body: string }
    > = {
      REFRESH_TOKEN_REUSE: {
        title: 'Зафиксирована повторная попытка использовать сессию',
        body: 'AERA обнаружила повторное использование refresh-токена и отозвала затронутую сессию. Проверьте активные устройства.',
      },
      EMAIL_CHANGED: {
        title: 'Email аккаунта изменён',
        body: 'Адрес электронной почты аккаунта AERA был изменён. Если это были не вы, проверьте активные сессии.',
      },
      PASSWORD_CHANGED: {
        title: 'Пароль изменён',
        body: 'Пароль аккаунта AERA был изменён, остальные активные сессии отозваны.',
      },
      PASSWORD_RESET_COMPLETED: {
        title: 'Пароль восстановлен',
        body: 'Пароль аккаунта AERA был сброшен через восстановление доступа, активные сессии отозваны.',
      },
      USER_BLOCKED: {
        title: 'Доступ к аккаунту заблокирован',
        body: 'Доступ к аккаунту AERA был заблокирован. Если это неожиданно, обратитесь в поддержку.',
      },
    }
    const message = copy[event.type]
    await notifications.emit({
      id: `ntf_${randomUUID()}`,
      userId: event.userId,
      type: 'SECURITY_ALERT',
      severity: 'CRITICAL',
      title: message.title,
      body: message.body,
      actionUrl: '/settings/security',
      dedupeKey: `security:${event.auditId}`,
      createdAt: event.at,
    })
  }
}

function paymentLifecycleHooks(runtime: IntegrationRuntime) {
  return {
    currentCrmUsage: async (workspaceId: string): Promise<number> => {
      const repo = await runtime.store.forWorkspace(workspaceId)
      return (await repo.listConnections()).filter(
        (connection) =>
          connection.kind === 'business' && connection.health.status !== 'disconnected',
      ).length
    },
    applyCrmSelection: async (
      workspaceId: string,
      keepIntegrationIds: readonly string[],
    ): Promise<void> => {
      const repo = await runtime.store.forWorkspace(workspaceId)
      const keep = new Set(keepIntegrationIds)
      const activeBusiness = (await repo.listConnections()).filter(
        (connection) =>
          connection.kind === 'business' && connection.health.status !== 'disconnected',
      )
      for (const connection of activeBusiness)
        if (!keep.has(connection.id))
          await runtime.removeConnection(repo, connection.id, 'system:billing')
    },
  }
}

async function workspaceActive(store: TenantStore, workspaceId: string): Promise<boolean> {
  try {
    return (await (await store.forWorkspace(workspaceId)).getWorkspace()).status === 'active'
  } catch {
    return false
  }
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
  const demoAt = now().toISOString()
  await authStore.ensureUser({
    id: DEMO_USER_ID,
    email: 'demo-owner@aera.invalid',
    displayName: 'Демо-владелец',
    firstName: 'Демо-владелец',
    lastName: null,
    emailVerifiedAt: demoAt,
    status: 'ACTIVE',
    // Local/demo composition only: gives automated Admin acceptance a platform operator.
    // Production never auto-promotes a registered customer.
    platformRole: 'ADMIN',
    createdAt: demoAt,
    updatedAt: demoAt,
    disabledAt: null,
  })
  const billingRepo = canonicalMemoryBillingRepository()
  const billing = new BillingFoundationService(billingRepo, {
    subscription: () => `sub_${randomUUID()}`,
    slot: () => `slot_${randomUUID()}`,
  })
  const entitlementRepo = new MemoryEntitlementRepository()
  const entitlements = new EntitlementService(entitlementRepo)
  const notifications = new NotificationService(new MemoryNotificationRepository())
  const paymentProvider = options.paymentProvider ?? unconfiguredPaymentProvider
  const payments = new LifecycleSafePaymentService(
    billing,
    memoryPaymentRepository(),
    entitlementRepo,
    paymentProvider,
    {
      checkout: () => `checkout_${randomUUID()}`,
      payment: () => `payment_${randomUUID()}`,
      paymentAttempt: () => `payment_attempt_${randomUUID()}`,
      subscriptionChange: () => `subscription_change_${randomUUID()}`,
      webhook: () => `payment_webhook_${randomUUID()}`,
    },
    paymentLifecycleHooks(runtime),
    {
      workspaceActive: (workspaceId) => workspaceActive(runtime.store, workspaceId),
      commitResumeIfActive: async ({ workspaceId, subscriptionId, at }) => {
        if (!(await workspaceActive(runtime.store, workspaceId))) return null
        const current = (await billing.workspaceState(workspaceId)).subscription
        if (!current || current.id !== subscriptionId || current.status !== 'ACTIVE') return null
        return billing.updateSubscriptionLifecycle({
          workspaceId,
          status: 'ACTIVE',
          cancelAtPeriodEnd: false,
          canceledAt: null,
          at: new Date(at),
        })
      },
    },
  )
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    {
      now,
      registrationOpen: true,
      delivery: options.authDelivery ?? new MemoryAuthDelivery(),
      onSecurityEvent: securityNotificationHook(notifications),
      ...(options.securityHashKeyBase64
        ? { securityHashKey: Buffer.from(options.securityHashKeyBase64, 'base64') }
        : {}),
    },
  )
  const desktopAuth = new DesktopAuthorizationService(
    auth,
    new MemoryDesktopAuthorizationRepository(),
    { now },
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
    teamDelivery: options.teamDelivery ?? new MemoryWorkspaceInvitationDelivery(),
    billing,
    entitlements,
    notifications,
    payments,
    ...(options.billingResultUrl ? { billingResultUrl: options.billingResultUrl } : {}),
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
  registerHealthRoutes(app, { now, ...(options.buildSha ? { buildSha: options.buildSha } : {}) })
  registerDesktopAuthRoutes(app, { auth, desktopAuth, now })
  registerWorkspaceLifecycleRoutes(app, { auth, store: runtime.store, billing, payments, now })
  return {
    app,
    runtime,
    auth,
    desktopAuth,
    billing,
    entitlements,
    notifications,
    payments,
    registry,
    dataset,
    syncIdle: () => drain,
  }
}

export type ProductionApiConfig = {
  databaseUrl: string
  credentialsKeyBase64: string
  securityHashKeyBase64: string
  webProxyKeyBase64: string
  billingResultUrl: string
  corsOrigins: readonly string[]
  auth: {
    provider: 'password'
    registrationOpen: boolean
    email: ResendAuthDeliveryConfig
  }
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
    /** Tests inject a migrated PGlite database; otherwise DATABASE_URL is used. */
    database?: { db: AeraDatabase; close: () => Promise<void> }
    authDelivery?: AuthDelivery
    teamDelivery?: WorkspaceInvitationDelivery
    paymentProvider?: PaymentProvider
  } = {},
) {
  const now = options.now ?? (() => new Date())
  const pg = options.database ?? createPostgresDb(config.databaseUrl)
  const store = new LifecycleDrizzleTenantStore(pg.db)
  const workspaceLifecycle = new DrizzleWorkspaceLifecycleStore(pg.db)
  const authStore = new DrizzleAuthStore(pg.db)
  const registry = createBuiltinConnectorRegistry({ restEgress: config.restEgress })
  const runtime = new IntegrationRuntime({
    store,
    vault: new CredentialVault({ keyBase64: config.credentialsKeyBase64 }),
    resolver: registry.resolve,
    now,
  })
  const billing = new BillingFoundationService(new DrizzleBillingRepository(pg.db), {
    subscription: () => `sub_${randomUUID()}`,
    slot: () => `slot_${randomUUID()}`,
  })
  const entitlementRepo = new DrizzleEntitlementRepository(pg.db)
  const entitlements = new EntitlementService(entitlementRepo)
  const notifications = new NotificationService(new DrizzleNotificationRepository(pg.db))
  const paymentProvider = options.paymentProvider ?? unconfiguredPaymentProvider
  const payments = new LifecycleSafePaymentService(
    billing,
    new DrizzlePaymentRepository(pg.db),
    entitlementRepo,
    paymentProvider,
    {
      checkout: () => `checkout_${randomUUID()}`,
      payment: () => `payment_${randomUUID()}`,
      paymentAttempt: () => `payment_attempt_${randomUUID()}`,
      subscriptionChange: () => `subscription_change_${randomUUID()}`,
      webhook: () => `payment_webhook_${randomUUID()}`,
    },
    paymentLifecycleHooks(runtime),
    {
      workspaceActive: (workspaceId) => workspaceActive(runtime.store, workspaceId),
      commitResumeIfActive: (input) =>
        workspaceLifecycle.commitSubscriptionResumeIfActive(input),
    },
  )
  const authDelivery = options.authDelivery ?? new ResendAuthDelivery(config.auth.email)
  const teamDelivery =
    options.teamDelivery ?? new ResendWorkspaceInvitationDelivery(config.auth.email)
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    {
      now,
      registrationOpen: config.auth.registrationOpen,
      securityHashKey: Buffer.from(config.securityHashKeyBase64, 'base64'),
      delivery: authDelivery,
      onSecurityEvent: securityNotificationHook(notifications),
    },
  )
  const desktopAuth = new DesktopAuthorizationService(
    auth,
    new DrizzleDesktopAuthorizationRepository(pg.db),
    { now },
  )
  const app = createApp({
    runtime,
    auth,
    teamDelivery,
    billing,
    entitlements,
    notifications,
    payments,
    billingResultUrl: config.billingResultUrl,
    now,
    ...(options.buildSha ? { buildSha: options.buildSha } : {}),
    // Tracking intake stays disabled in production until site keys and origin allowlists are
    // persisted; an in-memory map would silently change which sites are accepted on restart.
    trackingSites: new Map(),
    corsOrigins: config.corsOrigins,
    webProxyKey: Buffer.from(config.webProxyKeyBase64, 'base64'),
    restEgress: config.restEgress,
  })
  registerHealthRoutes(app, {
    now,
    ...(options.buildSha ? { buildSha: options.buildSha } : {}),
    readiness: async () => {
      // Read from the newest protocol table so readiness also fails if current migrations were
      // not applied, instead of merely proving that a TCP connection to PostgreSQL exists.
      await pg.db.select({ id: desktopAuthorizationCodes.id }).from(desktopAuthorizationCodes).limit(1)
    },
  })
  registerDesktopAuthRoutes(app, { auth, desktopAuth, now })
  registerWorkspaceLifecycleRoutes(app, {
    auth,
    store: runtime.store,
    billing,
    payments,
    deleteWorkspace: (workspaceId) => workspaceLifecycle.deleteIfBillingSafe(workspaceId),
    now,
  })
  return {
    app,
    runtime,
    auth,
    desktopAuth,
    billing,
    entitlements,
    notifications,
    payments,
    registry,
    close: pg.close,
  }
}
