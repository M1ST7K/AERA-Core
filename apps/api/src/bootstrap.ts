import {
  AuthService,
  MemoryAuthStore,
  PasswordIdentityProvider,
  type AuthStore,
  type ScryptParams,
  type VerificationMailer,
} from '@aera/auth'
import type { AmoTransport } from '@aera/connector-amocrm'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import {
  createPostgresDb,
  DrizzleAuthStore,
  DrizzleBillingCenterReader,
  DrizzleBillingLifecycleStore,
  DrizzleBillingReader,
  DrizzleBillingStore,
  DrizzleInvestigationStore,
  DrizzleOnboardingReader,
  DrizzleTeamMembershipReader,
  DrizzleTelegramDeliveryStore,
  DrizzleTelegramStore,
  DrizzleTenantStore,
  MemoryTelegramStore,
  type AeraDatabase,
} from '@aera/db'
import type { BillingReader, OnboardingReader } from '@aera/domain'
import { MemoryTenantStore, type TenantStore } from '@aera/ingestion'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
  runDueSyncJobs,
} from '@aera/integration-runtime'
import { createApp } from './app'
import { BillingPaymentService } from './billing-payments'
import {
  registerBillingRoutes,
  type BillingCenterReader,
  type BillingLifecycleStore,
} from './billing-routes'
import {
  ConsoleVerificationMailer,
  ResendVerificationMailer,
  SmtpVerificationMailer,
} from './email'
import { registerEffectiveEntitlementRoutes } from './effective-entitlements'
import { registerEmailVerificationRoutes } from './email-verification'
import {
  registerInvestigationRoutes,
  type InvestigationRouteStore,
} from './investigation-routes'
import { registerMarketingRoutes } from './marketing-routes'
import type { OAuthRuntimeConfig } from './oauth'
import { requireIntegrationProductAccess, requireProductAccess } from './product-access'
import { registerSignalRoutes } from './signal-routes'
import { registerTeamRoutes, type TeamMembershipReader } from './team-routes'
import { registerTelegramRoutes, type TelegramRuntimeConfig } from './telegram'
import { registerTelegramExperience } from './telegram-experience'
import { startTelegramNotificationScheduler } from './telegram-notifications'
import { registerTelegramProductAccessGuards } from './telegram-product-access'
import { YooKassaClient, type YooKassaConfig } from './yookassa'

export type BootstrapOptions = {
  now?: () => Date
  buildSha?: string
  corsOrigins?: readonly string[]
  credentialsKeyBase64?: string
  store?: TenantStore
  authStore?: AuthStore
  scrypt?: ScryptParams
  restEgress?: EgressPolicy
  telegram?: TelegramRuntimeConfig
  amoTransport?: AmoTransport
  /** Test seam for REST providers (catalog probes and in-process demo syncs). */
  restTransport?: RestTransport
  /** Read-only server onboarding authority; production uses PostgreSQL. */
  onboardingReader?: OnboardingReader
  /** Read-only commercial access authority; production uses PostgreSQL. */
  billingReader?: BillingReader
  /** Test/local Billing Center read model. Production uses PostgreSQL. */
  billingCenterReader?: BillingCenterReader
  /** Test/local Team roster read model. Production uses PostgreSQL. */
  teamReader?: TeamMembershipReader
  /** Optional durable Investigation seam for demo/tests. Production always uses PostgreSQL. */
  investigationStore?: InvestigationRouteStore
  /** Test/local seam. Production constructs payment billing from PostgreSQL + YooKassa config. */
  billing?: BillingPaymentService
  /** Test/local seam. Production always constructs lifecycle authority from PostgreSQL. */
  billingLifecycle?: BillingLifecycleStore
  verificationMailer?: VerificationMailer
  localVerificationUrl?: string
  oauth?: OAuthRuntimeConfig
}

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
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...(options.oauth ? { oauthClients: options.oauth.clients } : {}),
  })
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

  // Local/demo composition needs explicit synthetic read authorities so strict commercial guards
  // do not turn local onboarding into an unavailable workspace. These objects are never used by
  // production and never represent payment or TrialGrant truth; tests can override either reader.
  const demoAccessEndsAt = new Date(
    new Date(seededAt).getTime() + 365 * 24 * 60 * 60 * 1000,
  ).toISOString()
  const billingReader: BillingReader =
    options.billingReader ??
    ({
      getSubscriptionAccess: async (workspaceId: string) =>
        workspaceId === DEMO_WORKSPACE_ID
          ? {
              workspaceId,
              status: 'ACTIVE',
              currentPeriodEnd: demoAccessEndsAt,
            }
          : undefined,
    } satisfies BillingReader)
  const onboardingReader: OnboardingReader =
    options.onboardingReader ??
    ({
      getWorkspaceOnboarding: async (workspaceId: string) =>
        workspaceId === DEMO_WORKSPACE_ID
          ? {
              workspaceId,
              granteeUserId: DEMO_USER_ID,
              stage: 'activated',
              firstBusinessConnectionId: DEMO_CONNECTIONS.crm,
              activatedConnectionId: DEMO_CONNECTIONS.crm,
              activatedSyncJobId: 'demo_seed_sync',
              firstIntegrationActivatedAt: seededAt,
              createdAt: seededAt,
              updatedAt: seededAt,
            }
          : {
              workspaceId,
              granteeUserId: `local_${workspaceId}`,
              stage: 'workspace_created',
              firstBusinessConnectionId: null,
              activatedConnectionId: null,
              activatedSyncJobId: null,
              firstIntegrationActivatedAt: null,
              createdAt: seededAt,
              updatedAt: seededAt,
            },
      getTrialGrantForWorkspace: async () => undefined,
      getTrialGrantForGrantee: async () => undefined,
    } satisfies OnboardingReader)

  const productAuthority = {
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  }
  let drain: Promise<unknown> = Promise.resolve()
  const onSyncEnqueued = (workspaceId: string) => {
    drain = drain
      .then(async () =>
        runDueSyncJobs(runtime, await runtime.store.forWorkspace(workspaceId), { limit: 4, now }),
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
    billing: billingReader,
    onboarding: onboardingReader,
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
  })
  registerEmailVerificationRoutes(app, { auth, now })
  registerEffectiveEntitlementRoutes(app, {
    auth,
    store: runtime.store,
    now,
    billing: billingReader,
    onboarding: onboardingReader,
  })
  registerMarketingRoutes(app, {
    auth,
    store: runtime.store,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  })
  registerSignalRoutes(app, {
    auth,
    store: runtime.store,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  })
  registerInvestigationRoutes(app, {
    auth,
    store: runtime.store,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
    ...(options.investigationStore ? { investigations: options.investigationStore } : {}),
  })
  registerBillingRoutes(app, {
    auth,
    store: runtime.store,
    now,
    onboarding: onboardingReader,
    ...(options.billingCenterReader ? { center: options.billingCenterReader } : {}),
    ...(options.billing ? { billing: options.billing } : {}),
    ...(options.billingLifecycle ? { lifecycle: options.billingLifecycle } : {}),
  })
  registerTeamRoutes(app, {
    auth,
    store: runtime.store,
    ...(options.teamReader ? { team: options.teamReader } : {}),
  })
  if (options.telegram) {
    const telegramStore = new MemoryTelegramStore()
    registerTelegramExperience(app, options.telegram, telegramStore)
    registerTelegramProductAccessGuards(app, {
      auth,
      tenantStore: runtime.store,
      telegramStore,
      config: options.telegram,
      now,
      requireProductRead: async (workspaceId) => {
        await requireProductAccess(workspaceId, 'read', productAuthority)
      },
      requireIntegrationWrite: async (workspaceId) => {
        await requireIntegrationProductAccess(workspaceId, 'write', productAuthority)
      },
    })
    registerTelegramRoutes(app, {
      runtime,
      auth,
      telegramStore,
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
  email?:
    | { provider: 'resend'; apiKey: string; from: string; verifyUrl: string }
    | {
        provider: 'smtp'
        host: string
        port: number
        username: string
        password: string
        from: string
        verifyUrl: string
      }
  restEgress: EgressPolicy
}

export async function bootstrapProductionApi(
  config: ProductionApiConfig,
  options: {
    now?: () => Date
    buildSha?: string
    scrypt?: ScryptParams
    telegram?: TelegramRuntimeConfig
    oauth?: OAuthRuntimeConfig
    yookassa?: YooKassaConfig
    verificationMailer?: VerificationMailer
    onboardingReader?: OnboardingReader
    billingReader?: BillingReader
    billingCenterReader?: BillingCenterReader
    teamReader?: TeamMembershipReader
    database?: { db: AeraDatabase; close: () => Promise<void> }
  } = {},
) {
  if (
    config.auth.registrationOpen &&
    !options.database &&
    !options.verificationMailer &&
    !config.email
  )
    throw new Error('Production email verification transport is required')

  const now = options.now ?? (() => new Date())
  const pg = options.database ?? createPostgresDb(config.databaseUrl)
  const store = new DrizzleTenantStore(pg.db)
  const authStore = new DrizzleAuthStore(pg.db)
  const registry = createBuiltinConnectorRegistry({
    restEgress: config.restEgress,
    ...(options.oauth ? { oauthClients: options.oauth.clients } : {}),
  })
  const runtime = new IntegrationRuntime({
    store,
    vault: new CredentialVault({ keyBase64: config.credentialsKeyBase64 }),
    resolver: registry.resolve,
    now,
  })
  const verificationMailer =
    options.verificationMailer ??
    (config.email?.provider === 'resend'
      ? new ResendVerificationMailer({
          apiKey: config.email.apiKey,
          from: config.email.from,
          verifyUrl: config.email.verifyUrl,
        })
      : config.email?.provider === 'smtp'
        ? new SmtpVerificationMailer({
            host: config.email.host,
            port: config.email.port,
            username: config.email.username,
            password: config.email.password,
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
  const onboardingReader = options.onboardingReader ?? new DrizzleOnboardingReader(pg.db)
  const billingReader = options.billingReader ?? new DrizzleBillingReader(pg.db)
  const billingCenterReader = options.billingCenterReader ?? new DrizzleBillingCenterReader(pg.db)
  const teamReader = options.teamReader ?? new DrizzleTeamMembershipReader(pg.db)
  const investigationStore = new DrizzleInvestigationStore(pg.db)
  const productAuthority = {
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  }
  const app = createApp({
    runtime,
    auth,
    now,
    ...(options.buildSha ? { buildSha: options.buildSha } : {}),
    trackingSites: new Map(),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
    billing: billingReader,
    onboarding: onboardingReader,
    ...(options.oauth ? { oauth: options.oauth } : {}),
  })
  registerEmailVerificationRoutes(app, { auth, now })
  registerEffectiveEntitlementRoutes(app, {
    auth,
    store: runtime.store,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  })
  registerMarketingRoutes(app, {
    auth,
    store: runtime.store,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  })
  registerSignalRoutes(app, {
    auth,
    store: runtime.store,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  })
  registerInvestigationRoutes(app, {
    auth,
    store: runtime.store,
    investigations: investigationStore,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  })
  const billingStore = new DrizzleBillingStore(pg.db)
  const lifecycle = new DrizzleBillingLifecycleStore(pg.db)
  const billing = options.yookassa
    ? new BillingPaymentService(billingStore, new YooKassaClient(options.yookassa), now, lifecycle)
    : undefined
  registerBillingRoutes(app, {
    auth,
    store: runtime.store,
    lifecycle,
    center: billingCenterReader,
    onboarding: onboardingReader,
    now,
    ...(billing ? { billing } : {}),
  })
  registerTeamRoutes(app, {
    auth,
    store: runtime.store,
    team: teamReader,
  })

  let stopTelegramNotifications: (() => void) | undefined
  if (options.telegram) {
    const telegramStore = new DrizzleTelegramStore(pg.db)
    registerTelegramExperience(app, options.telegram, telegramStore)
    registerTelegramProductAccessGuards(app, {
      auth,
      tenantStore: runtime.store,
      telegramStore,
      config: options.telegram,
      now,
      requireProductRead: async (workspaceId) => {
        await requireProductAccess(workspaceId, 'read', productAuthority)
      },
      requireIntegrationWrite: async (workspaceId) => {
        await requireIntegrationProductAccess(workspaceId, 'write', productAuthority)
      },
    })
    registerTelegramRoutes(app, { runtime, auth, telegramStore, config: options.telegram, now })
    stopTelegramNotifications = startTelegramNotificationScheduler({
      tenantStore: runtime.store,
      telegramStore,
      deliveryStore: new DrizzleTelegramDeliveryStore(pg.db),
      config: options.telegram,
      requireProductRead: async (workspaceId) => {
        await requireProductAccess(workspaceId, 'read', productAuthority)
      },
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
