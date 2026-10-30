import { randomUUID } from 'node:crypto'
import {
  AuthService,
  MemoryAuthStore,
  MemorySecuritySettingsStore,
  MemoryTwoFactorStore,
  PasswordIdentityProvider,
  type AuthStore,
  type ScryptParams,
  type VerificationMailer,
} from '@aera/auth'
import {
  createPostgresDb,
  DrizzleAuthStore,
  DrizzleBillingLifecycleStore,
  DrizzleAiRequestMeter,
  DrizzleAiSpendStore,
  DrizzleBillingReader,
  DrizzleBillingStore,
  DrizzleForecastSnapshotStore,
  DrizzleFreeAccessStore,
  DrizzleInsightStateStore,
  DrizzleAskAeraHistoryStore,
  DrizzleCommerceBookStore,
  DrizzleMaxStore,
  MemoryCommerceBookStore,
  type CommerceBookStore,
  MemoryForecastSnapshotStore,
  MemoryFreeAccessStore,
  MemoryInsightStateStore,
  MemoryAskAeraHistoryStore,
  DrizzleOnboardingReader,
  DrizzleProfileDirectory,
  DrizzleAutomationRepository,
  DrizzleNotificationStore,
  DrizzleSecuritySettingsStore,
  DrizzleTwoFactorStore,
  DrizzleTelegramDeliveryStore,
  DrizzleTelegramStore,
  DrizzleReportSubscriptionStore,
  MemoryReportSubscriptionStore,
  TeamDrizzleTenantStore,
  AutomationService,
  MemoryAutomationRepository,
  MemoryNotificationStore,
  MemoryTelegramStore,
  CrmNativeRecordsStore,
  MemoryCabinetOverlay,
  DrizzleCabinetOverlay,
  MemoryCrmStore,
  DrizzleCrmStore,
  type CrmStore,
  type NativeRecordsStore,
  MemoryAccessPolicyStore,
  DrizzleAccessPolicyStore,
  MemoryServiceDeskStore,
  DrizzleServiceDeskStore,
  type AeraDatabase,
  type WebhookTransport,
} from '@aera/db'
import type { AmoTransport } from '@aera/connector-amocrm'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import {
  resolveWorkspaceFreeze,
  type AiRequestMeter,
  type BillingReader,
  type OnboardingReader,
} from '@aera/domain'
import {
  createBuiltinConnectorRegistry,
  CredentialVault,
  IntegrationRuntime,
  runDueSyncJobs,
} from '@aera/integration-runtime'
import { createApp } from './app'
import {
  AUTOMATION_SCHEDULER_ACTOR,
  registerAutomationRoutes,
  writeAutomationAudits,
} from './automation'
import { startAutomationEmailScheduler } from './automation-email-delivery'
import { startAutomationResumeScheduler } from './automation-scheduler'
import { createHttpsWebhookTransport } from './automation-webhook'
import { BillingPaymentService } from './billing-payments'
import { registerBillingRoutes, type BillingLifecycleStore } from './billing-routes'
import { registerCommerceBookRoutes, type CommerceCrmLinks } from './commerce-book'
import { registerCrmRoutes } from './crm'
import {
  callFollowupSignals,
  callFollowupTelegramAlerts,
  registerCallFollowupRoutes,
} from './call-followup'
import {
  clientRiskTelegramAlerts,
  registerClientRiskRoutes,
  runClientRiskActions,
} from './client-risk'
import { registerRecordAccessRoutes } from './record-access'
import { registerServiceDeskRoutes } from './service-desk'
import { applyAcceptedQuoteToDeal } from './quote-deal'
import { CloudPaymentsClient, type CloudPaymentsConfig } from './cloudpayments'
import {
  ConsoleVerificationMailer,
  ResendVerificationMailer,
  SmtpVerificationMailer,
} from './email'
import { registerEffectiveEntitlementRoutes } from './effective-entitlements'
import { registerEmailVerificationRoutes } from './email-verification'
import { registerPlatformRoutes } from './platform'
import { MaxClient } from './max'
import type { MaxRuntimeConfig } from './max-config'
import {
  NotificationCenter,
  registerNotificationRoutes,
  startAppNotificationScheduler,
} from './notifications'
import {
  consoleLoginAlertTransport,
  LoginAlerts,
  registerSecuritySettingsRoutes,
  resendLoginAlertTransport,
  smtpLoginAlertTransport,
  type LoginAlertTransport,
} from './login-alerts'
import type { RevenueControlCheckoutSource } from './revenue-control'
import {
  registerRevenueControlPaymentRoutes,
  RevenueControlPaymentService,
} from './revenue-control-payments'
import { recordValueEvent } from './value-events'
import { createSalesMail } from './sales-mail'
import { registerPaymentReminderRoutes, type ReminderMail } from './payment-reminders'
import { registerTelegramExperience } from './telegram-experience'
import { registerTwoFactorRoutes, TwoFactorService } from './two-factor'
import { CallAnalysisStore, callRecordingQueue } from './call-analysis'
import {
  aiQuotaSignals,
  aiQuotaTelegramAlerts,
  aiUnitPricesFromEnv,
  operatorUserIdsFromEnv,
  registerAiUsageRoutes,
} from './ai-spend'
import { emailNoticeChannel, emailSend, maxNoticeChannel } from './channels'
import { combineAlerts, startTelegramNotificationScheduler } from './telegram-notifications'
import {
  createReportSweep,
  registerReportSubscriptionRoutes,
  startReportScheduler,
  telegramReportSender,
  type ReportDeps,
  type TelegramReportSender,
} from './report-subscriptions'
import {
  MemoryProfileDirectory,
  registerTeamRoutes,
  type ProfileDirectory,
  type TeamTenantStore,
} from './team'
import { registerNativeRecordRoutes } from './native-records'
import { registerSyncedRecordRoutes } from './synced-records'
import { TeamMemoryTenantStore } from './team-memory-store'
import { consoleInviteTransport, type InviteTransport } from './invite-email'
import { TBankClient, type TBankConfig } from './tbank'
import type { OAuthRuntimeConfig } from './oauth'
import { registerTelegramRoutes, type TelegramRuntimeConfig } from './telegram'
import { YooKassaClient, type YooKassaConfig } from './yookassa'

export type BootstrapOptions = {
  now?: () => Date
  /** Replaces the Bot API call for report deliveries (tests). */
  reportSender?: TelegramReportSender
  buildSha?: string
  corsOrigins?: readonly string[]
  credentialsKeyBase64?: string
  store?: TeamTenantStore
  authStore?: AuthStore
  profiles?: ProfileDirectory
  scrypt?: ScryptParams
  restEgress?: EgressPolicy
  telegram?: TelegramRuntimeConfig
  amoTransport?: AmoTransport
  restTransport?: RestTransport
  onboardingReader?: OnboardingReader
  billingReader?: BillingReader
  aiRequests?: AiRequestMeter
  billing?: BillingPaymentService
  revenuePayments?: RevenueControlPaymentService
  checkout?: RevenueControlCheckoutSource
  billingLifecycle?: BillingLifecycleStore
  verificationMailer?: VerificationMailer
  loginAlertTransport?: LoginAlertTransport
  inviteTransport?: InviteTransport
  localVerificationUrl?: string
  oauth?: OAuthRuntimeConfig
  webhookTransport?: WebhookTransport
  commerceStore?: CommerceBookStore
  /** Demo/test transport for «Напоминания об оплате»; without it sending answers 503. */
  reminderMail?: ReminderMail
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
  const authStore = options.authStore ?? new MemoryAuthStore()
  if (options.authStore && !options.profiles) {
    const mutable = authStore as AuthStore & { updateDisplayName?: unknown }
    if (typeof mutable.updateDisplayName !== 'function')
      throw new Error(
        'Custom authStore requires a ProfileDirectory with display-name mutation support',
      )
  }
  const profiles = options.profiles ?? new MemoryProfileDirectory(authStore)
  const store = options.store ?? new TeamMemoryTenantStore(profiles)
  const runtime = new IntegrationRuntime({ store, vault, resolver: registry.resolve, now })
  const { dataset } = await provisionDemoWorkspace(runtime, { now: now() })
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
  const twoFactor = new TwoFactorService(
    new MemoryTwoFactorStore(),
    authStore,
    options.credentialsKeyBase64,
    now,
  )
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    { now, registrationOpen: true, verificationMailer, secondFactor: twoFactor },
  )
  let drain: Promise<unknown> = Promise.resolve()
  const onSyncEnqueued = (workspaceId: string) => {
    drain = drain
      .then(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        return runDueSyncJobs(runtime, await runtime.store.forWorkspace(workspaceId), {
          limit: 4,
          now,
        })
      })
      .catch((error: unknown) =>
        console.error('[api] demo sync failed:', error instanceof Error ? error.message : error),
      )
  }
  const securitySettings = new MemorySecuritySettingsStore()
  const loginAlerts = new LoginAlerts(
    securitySettings,
    options.loginAlertTransport ?? consoleLoginAlertTransport,
    options.localVerificationUrl ?? 'http://localhost:3000/verify-email',
  )
  const crm = new MemoryCrmStore()
  const nativeRecords = new CrmNativeRecordsStore(crm, new MemoryCabinetOverlay())
  const recordAccess = new MemoryAccessPolicyStore()
  const serviceDesk = new MemoryServiceDeskStore()
  const app = createApp({
    runtime,
    auth,
    now,
    nativeRecords,
    serviceDesk,
    onLogin: (event) => void loginAlerts.notify(event),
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
    ...(options.onboardingReader ? { onboarding: options.onboardingReader } : {}),
    ...(options.billingReader ? { billing: options.billingReader } : {}),
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
  })
  registerTeamRoutes(app, {
    auth,
    store,
    profiles,
    now,
    invites: {
      send: options.inviteTransport ?? consoleInviteTransport(),
      baseUrl: options.localVerificationUrl ?? 'http://localhost:3000',
    },
  })
  registerSyncedRecordRoutes(app, { auth, store })
  registerNativeRecordRoutes(app, { auth, store, records: nativeRecords, now })
  registerCrmRoutes(app, { auth, store, profiles, crm, policies: recordAccess, now })
  registerCallFollowupRoutes(app, { auth, store, crm, policies: recordAccess, now })
  registerRecordAccessRoutes(app, { auth, store, policies: recordAccess, now })
  registerServiceDeskRoutes(app, { auth, store, profiles, desk: serviceDesk, now })
  registerPlatformRoutes(app, { auth, store, profiles, now })
  registerEmailVerificationRoutes(app, { auth, now })
  registerSecuritySettingsRoutes(app, { auth, settings: securitySettings, now })
  registerTwoFactorRoutes(app, { auth, twoFactor, now })
  registerNotificationRoutes(app, {
    auth,
    center: new NotificationCenter(
      new MemoryNotificationStore(),
      options.credentialsKeyBase64,
      now,
    ),
    now,
  })
  registerAutomationRoutes(app, {
    auth,
    store: runtime.store,
    now,
    service: new AutomationService(
      new MemoryAutomationRepository({
        work: async (workspaceId) => (await runtime.store.forWorkspace(workspaceId)).work(),
      }),
      now,
      () => `auto_${randomUUID()}`,
      () => randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
      options.webhookTransport ?? createHttpsWebhookTransport(),
      { isActiveMember: activeMember(runtime.store) },
    ),
    ...(options.billingReader && options.onboardingReader
      ? {
          isFrozen: async (workspaceId: string) =>
            (
              await resolveWorkspaceFreeze(workspaceId, {
                billing: options.billingReader!,
                onboarding: options.onboardingReader!,
                now: now(),
              })
            ).frozen,
        }
      : {}),
  })
  const checkout =
    options.checkout ??
    (options.revenuePayments
      ? (workspace: { baseCurrency: string }) =>
          options.revenuePayments!.checkoutAuthority(workspace.baseCurrency)
      : null)
  registerEffectiveEntitlementRoutes(app, {
    auth,
    store: runtime.store,
    now,
    ...(options.billingReader ? { billing: options.billingReader } : {}),
    ...(options.onboardingReader ? { onboarding: options.onboardingReader } : {}),
    ...(options.aiRequests ? { aiRequests: options.aiRequests } : {}),
    freeAccess: new MemoryFreeAccessStore(),
    insightStates: new MemoryInsightStateStore(),
    forecastSnapshots: new MemoryForecastSnapshotStore(),
    askHistory: new MemoryAskAeraHistoryStore(),
    checkout,
    paymentsEnabled: options.billing !== undefined,
  })
  registerBillingRoutes(app, {
    auth,
    store: runtime.store,
    now,
    ...(options.billing ? { billing: options.billing } : {}),
    ...(options.billingLifecycle ? { lifecycle: options.billingLifecycle } : {}),
  })
  const commerceBook = options.commerceStore ?? new MemoryCommerceBookStore()
  registerCommerceBookRoutes(app, {
    auth,
    store,
    commerce: commerceBook,
    now,
    crm: commerceCrm(crm, nativeRecords, now),
  })
  registerClientRiskRoutes(app, {
    auth,
    store,
    commerce: commerceBook,
    crm,
    desk: serviceDesk,
    policies: recordAccess,
    now,
  })
  registerPaymentReminderRoutes(app, {
    auth,
    store,
    commerce: commerceBook,
    now,
    ...(options.reminderMail ? { mail: options.reminderMail } : {}),
  })
  registerRevenueControlPaymentRoutes(app, {
    auth,
    store: runtime.store,
    ...(options.revenuePayments ? { payments: options.revenuePayments } : {}),
  })
  const demoFreeze =
    options.billingReader && options.onboardingReader
      ? async (workspaceId: string) =>
          (
            await resolveWorkspaceFreeze(workspaceId, {
              billing: options.billingReader!,
              onboarding: options.onboardingReader!,
              now: now(),
            })
          ).frozen
      : undefined
  const telegramStore = options.telegram ? new MemoryTelegramStore() : undefined
  const reportDeps: ReportDeps = {
    store: new MemoryReportSubscriptionStore(),
    tenants: store,
    nativeRecords,
    now,
    ...(demoFreeze ? { isFrozen: demoFreeze } : {}),
    ...(telegramStore && options.telegram
      ? {
          telegram: {
            accounts: telegramStore,
            send: options.reportSender ?? telegramReportSender(options.telegram.botToken),
          },
        }
      : {}),
  }
  registerReportSubscriptionRoutes(app, { ...reportDeps, auth })
  const reports = { store: reportDeps.store, sweep: createReportSweep(reportDeps) }
  if (options.telegram && telegramStore) {
    registerTelegramExperience(app, options.telegram, telegramStore)
    registerTelegramRoutes(app, {
      runtime,
      auth,
      telegramStore,
      config: options.telegram,
      now,
      onSyncEnqueued,
      ...(options.aiRequests ? { aiRequests: options.aiRequests } : {}),
      ...(options.billingReader && options.onboardingReader
        ? {
            isFrozen: async (workspaceId: string) =>
              (
                await resolveWorkspaceFreeze(workspaceId, {
                  billing: options.billingReader!,
                  onboarding: options.onboardingReader!,
                  now: now(),
                })
              ).frozen,
          }
        : {}),
    })
  }
  return { app, runtime, auth, registry, dataset, reports, telegramStore, syncIdle: () => drain }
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
    max?: MaxRuntimeConfig
    oauth?: OAuthRuntimeConfig
    yookassa?: YooKassaConfig
    tbank?: TBankConfig
    cloudPayments?: CloudPaymentsConfig
    checkout?: RevenueControlCheckoutSource
    verificationMailer?: VerificationMailer
    loginAlertTransport?: LoginAlertTransport
    inviteTransport?: InviteTransport
    onboardingReader?: OnboardingReader
    billingReader?: BillingReader
    database?: { db: AeraDatabase; close: () => Promise<void> }
    webhookTransport?: WebhookTransport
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
  const store = new TeamDrizzleTenantStore(pg.db)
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
  const twoFactor = new TwoFactorService(
    new DrizzleTwoFactorStore(pg.db),
    authStore,
    config.credentialsKeyBase64,
    now,
  )
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    {
      now,
      registrationOpen: config.auth.registrationOpen,
      secondFactor: twoFactor,
      ...(verificationMailer ? { verificationMailer } : {}),
    },
  )
  const onboardingReader = options.onboardingReader ?? new DrizzleOnboardingReader(pg.db)
  const billingReader = options.billingReader ?? new DrizzleBillingReader(pg.db)
  const aiRequests = new DrizzleAiRequestMeter(pg.db)
  const aiSpend = new DrizzleAiSpendStore(pg.db)
  const isFrozen = async (workspaceId: string) =>
    (
      await resolveWorkspaceFreeze(workspaceId, {
        billing: billingReader,
        onboarding: onboardingReader,
        now: now(),
      })
    ).frozen
  const securitySettings = new DrizzleSecuritySettingsStore(pg.db)
  const loginAlertTransport =
    options.loginAlertTransport ??
    (config.email?.provider === 'resend'
      ? resendLoginAlertTransport({ apiKey: config.email.apiKey, from: config.email.from })
      : config.email?.provider === 'smtp'
        ? smtpLoginAlertTransport({
            host: config.email.host,
            port: config.email.port,
            username: config.email.username,
            password: config.email.password,
            from: config.email.from,
          })
        : undefined)
  const loginAlerts = loginAlertTransport
    ? new LoginAlerts(
        securitySettings,
        loginAlertTransport,
        config.email?.verifyUrl ?? 'https://aera-platform.ru/',
      )
    : undefined
  const crm = new DrizzleCrmStore(pg.db)
  const nativeRecords = new CrmNativeRecordsStore(crm, new DrizzleCabinetOverlay(pg.db))
  const recordAccess = new DrizzleAccessPolicyStore(pg.db)
  const salesMail = config.email ? createSalesMail(config.email) : undefined
  const automationRepo = new DrizzleAutomationRepository(pg.db)
  const serviceDesk = new DrizzleServiceDeskStore(pg.db)
  const callAnalysis = new CallAnalysisStore(pg.db)
  const app = createApp({
    runtime,
    auth,
    now,
    nativeRecords,
    serviceDesk,
    callRecordings: callRecordingQueue(callAnalysis),
    ...(loginAlerts ? { onLogin: (event) => void loginAlerts.notify(event) } : {}),
    ...(options.buildSha ? { buildSha: options.buildSha } : {}),
    trackingSites: new Map(),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
    onboarding: onboardingReader,
    billing: billingReader,
    ...(salesMail ? { salesMail } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
  })
  const inviteTransport = options.inviteTransport ?? loginAlertTransport
  const profiles = new DrizzleProfileDirectory(pg.db)
  registerSyncedRecordRoutes(app, { auth, store })
  registerNativeRecordRoutes(app, { auth, store, records: nativeRecords, now })
  registerTeamRoutes(app, {
    auth,
    store,
    profiles,
    now,
    ...(inviteTransport
      ? {
          invites: {
            send: inviteTransport,
            baseUrl: config.email?.verifyUrl ?? 'https://aera-platform.ru/',
          },
        }
      : {}),
  })
  registerPlatformRoutes(app, { auth, store, profiles, now })
  registerCrmRoutes(app, { auth, store, profiles, crm, policies: recordAccess, now })
  registerCallFollowupRoutes(app, { auth, store, crm, policies: recordAccess, now })
  registerRecordAccessRoutes(app, { auth, store, policies: recordAccess, now })
  registerServiceDeskRoutes(app, { auth, store, profiles, desk: serviceDesk, now })
  registerEmailVerificationRoutes(app, { auth, now })
  registerSecuritySettingsRoutes(app, { auth, settings: securitySettings, now })
  registerTwoFactorRoutes(app, { auth, twoFactor, now })
  const notifications = new NotificationCenter(
    new DrizzleNotificationStore(pg.db),
    config.credentialsKeyBase64,
    now,
  )
  registerNotificationRoutes(app, { auth, center: notifications, now })
  const automationService = new AutomationService(
    automationRepo,
    now,
    () => `auto_${randomUUID()}`,
    () => randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
    options.webhookTransport ?? createHttpsWebhookTransport(),
    {
      isActiveMember: activeMember(runtime.store),
      emailDelivery: Boolean(salesMail && config.email),
    },
  )
  registerAutomationRoutes(app, {
    auth,
    store: runtime.store,
    now,
    isFrozen,
    service: automationService,
  })
  const automationResume = startAutomationResumeScheduler({
    service: automationService,
    isFrozen,
    isWorkspaceActive: async (workspaceId) => {
      const workspace = await (await runtime.store.forWorkspace(workspaceId)).getWorkspace()
      return (workspace.status ?? 'active') === 'active'
    },
    writeAudits: (workspaceId, audits) =>
      writeAutomationAudits(
        runtime.store,
        workspaceId,
        AUTOMATION_SCHEDULER_ACTOR,
        audits,
        now().toISOString(),
      ),
    now,
  })
  const stopAutomationEmail =
    salesMail && config.email
      ? startAutomationEmailScheduler({
          repository: automationRepo,
          listWorkspaceIds: () => runtime.store.listWorkspaceIds(),
          mail: ({ workspaceId, to, subject, text }) =>
            salesMail({ workspaceId, from: config.email!.from, to, subject, text }),
          now,
        })
      : undefined
  const commerceBook = new DrizzleCommerceBookStore(pg.db)
  const followupSignals = callFollowupSignals(crm)
  const quotaSignals = aiQuotaSignals(aiRequests)
  const stopAppNotifications = startAppNotificationScheduler({
    tenantStore: runtime.store,
    center: notifications,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
    extraSignals: async (input) => [
      ...(await quotaSignals(input)),
      ...(await followupSignals(input)),
      ...(await runClientRiskActions(
        { commerce: commerceBook, crm, desk: serviceDesk, isActiveMember: input.isActiveMember },
        input.repo,
        input.workspace,
        input.lang,
        input.at,
      )),
    ],
  })
  const billingStore = new DrizzleBillingStore(pg.db)
  const lifecycle = new DrizzleBillingLifecycleStore(pg.db)
  const historicalBilling = options.yookassa
    ? new BillingPaymentService(billingStore, new YooKassaClient(options.yookassa), now, lifecycle)
    : undefined
  const revenuePayments =
    options.tbank || options.cloudPayments
      ? new RevenueControlPaymentService({
          store: billingStore,
          db: pg.db,
          lifecycle,
          now,
          onValueEvent: async (event) => {
            const repo = await runtime.store.forWorkspace(event.workspaceId)
            await recordValueEvent(repo, { actorId: 'system', ...event })
          },
          ...(options.tbank ? { tbank: new TBankClient(options.tbank) } : {}),
          ...(options.cloudPayments
            ? { cloudPayments: new CloudPaymentsClient(options.cloudPayments) }
            : {}),
        })
      : undefined
  const checkout =
    options.checkout ??
    (revenuePayments
      ? (workspace: { baseCurrency: string }) =>
          revenuePayments.checkoutAuthority(workspace.baseCurrency)
      : null)
  registerEffectiveEntitlementRoutes(app, {
    auth,
    store: runtime.store,
    billing: billingReader,
    onboarding: onboardingReader,
    aiRequests,
    aiSpend,
    freeAccess: new DrizzleFreeAccessStore(pg.db),
    insightStates: new DrizzleInsightStateStore(pg.db),
    forecastSnapshots: new DrizzleForecastSnapshotStore(pg.db),
    askHistory: new DrizzleAskAeraHistoryStore(pg.db),
    checkout,
    paymentsEnabled: options.yookassa !== undefined,
    now,
  })
  registerAiUsageRoutes(app, {
    auth,
    store: runtime.store,
    aiRequests,
    spend: aiSpend,
    prices: aiUnitPricesFromEnv(process.env),
    operators: operatorUserIdsFromEnv(process.env),
    now,
  })
  registerBillingRoutes(app, {
    auth,
    store: runtime.store,
    lifecycle,
    allowLegacyCheckout: false,
    now,
    ...(historicalBilling ? { billing: historicalBilling } : {}),
  })
  registerCommerceBookRoutes(app, {
    auth,
    store: runtime.store,
    commerce: commerceBook,
    now,
    crm: commerceCrm(crm, nativeRecords, now),
  })
  registerClientRiskRoutes(app, {
    auth,
    store: runtime.store,
    commerce: commerceBook,
    crm,
    desk: serviceDesk,
    policies: recordAccess,
    now,
  })
  registerPaymentReminderRoutes(app, {
    auth,
    store: runtime.store,
    commerce: commerceBook,
    now,
    ...(salesMail && config.email
      ? {
          mail: ({ workspaceId, to, subject, text }) =>
            salesMail({ workspaceId, from: config.email!.from, to, subject, text }),
        }
      : {}),
  })
  registerRevenueControlPaymentRoutes(app, {
    auth,
    store: runtime.store,
    ...(revenuePayments ? { payments: revenuePayments } : {}),
  })

  const prodTelegramStore = options.telegram ? new DrizzleTelegramStore(pg.db) : undefined
  const prodMaxStore = options.max ? new DrizzleMaxStore(pg.db) : undefined
  const maxClient = options.max ? new MaxClient(options.max) : undefined
  // Email copies and email reports go only through the SMTP mailbox hosted in Russia (152-ФЗ):
  // a foreign mail API never receives customer business data.
  const channelEmail =
    salesMail && config.email?.provider === 'smtp'
      ? emailSend(salesMail, config.email.from)
      : undefined
  const cabinetBaseUrl = new URL(config.email?.verifyUrl ?? 'https://aera-platform.ru/').origin
  notifications.useChannels(
    [
      ...(prodMaxStore && maxClient
        ? [
            maxNoticeChannel({
              accounts: prodMaxStore,
              sendText: (chatId, text) => maxClient.sendText(chatId, text),
              baseUrl: cabinetBaseUrl,
            }),
          ]
        : []),
      ...(channelEmail
        ? [emailNoticeChannel({ users: authStore, send: channelEmail, baseUrl: cabinetBaseUrl })]
        : []),
    ],
    // A copy is retried only while its recipient is still an active member of the workspace.
    async (userId, workspaceId) =>
      (await runtime.store.listMemberships(userId)).some(
        (item) => item.workspaceId === workspaceId && item.status === 'active',
      ),
  )
  const reportDeps: ReportDeps = {
    store: new DrizzleReportSubscriptionStore(pg.db),
    tenants: runtime.store,
    nativeRecords,
    callStats: (workspaceId, from, to) => callAnalysis.stats(workspaceId, from, to),
    now,
    isFrozen,
    isUserActive: async (userId) => {
      const user = await authStore.getUser(userId)
      return Boolean(user && !user.disabledAt)
    },
    ...(prodTelegramStore && options.telegram
      ? {
          telegram: {
            accounts: prodTelegramStore,
            send: telegramReportSender(options.telegram.botToken),
          },
        }
      : {}),
    ...(prodMaxStore && maxClient
      ? {
          max: {
            accounts: prodMaxStore,
            send: ({ chatId, text }) => maxClient.sendText(chatId, text),
          },
        }
      : {}),
    ...(channelEmail ? { email: { users: authStore, send: channelEmail } } : {}),
  }
  registerReportSubscriptionRoutes(app, { ...reportDeps, auth })
  const reportScheduler = startReportScheduler(reportDeps)

  let stopTelegramNotifications: (() => void) | undefined
  if (options.telegram && prodTelegramStore) {
    const telegramStore = prodTelegramStore
    registerTelegramExperience(app, options.telegram, telegramStore)
    registerTelegramRoutes(app, {
      runtime,
      auth,
      telegramStore,
      config: options.telegram,
      now,
      aiRequests,
      isFrozen,
    })
    stopTelegramNotifications = startTelegramNotificationScheduler({
      tenantStore: runtime.store,
      telegramStore,
      deliveryStore: new DrizzleTelegramDeliveryStore(pg.db),
      config: options.telegram,
      now,
      isFrozen,
      extraAlerts: combineAlerts(
        aiQuotaTelegramAlerts(aiRequests),
        callFollowupTelegramAlerts(crm, now),
        clientRiskTelegramAlerts(
          { commerce: commerceBook, crm, desk: serviceDesk, policies: recordAccess },
          now,
        ),
      ),
    })
  }

  return {
    app,
    runtime,
    auth,
    registry,
    callAnalysis,
    aiRequests,
    aiSpend,
    close: async () => {
      stopTelegramNotifications?.()
      stopAutomationEmail?.()
      stopAppNotifications()
      await reportScheduler.stop()
      await automationResume.stop()
      await pg.close()
    },
  }
}

function activeMember(store: Pick<IntegrationRuntime['store'], 'listMemberships'>) {
  return async (workspaceId: string, userId: string) =>
    (await store.listMemberships(userId)).some(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )
}

function commerceCrm(
  crm: CrmStore,
  records: NativeRecordsStore,
  now: () => Date,
): CommerceCrmLinks {
  return {
    exists: async (workspaceId, type, id) => {
      const record = await crm.getRecord(workspaceId, type, id)
      return Boolean(record && !record.deletedAt)
    },
    setDealAmountFromQuote: async (input) => {
      await applyAcceptedQuoteToDeal({
        crm,
        records,
        workspaceId: input.workspaceId,
        actorId: 'system',
        now: now().toISOString(),
        quoteId: input.quoteId,
        dealRef: { type: 'deal', id: input.dealId },
        expectedAmountMinor: input.amountMinor,
        currency: input.currency,
      })
    },
  }
}
