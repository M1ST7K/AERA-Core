import { staleDealTelegramAlerts } from './stale-deal-alerts'
import { registerChainAuditRoutes } from './chain-audit'
import { registerDealCycleRoutes } from './deal-cycle'
import { registerMailSlaRoutes } from './mail-sla'
import { registerStaleDealRoutes } from './stale-deals'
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
  recordOwnerPhone,
  readOnSaleCatalog,
  DrizzleBillingReader,
  DrizzleBillingStore,
  DrizzleForecastSnapshotStore,
  DrizzleFreeAccessStore,
  DrizzleInsightStateStore,
  DrizzleAskAeraHistoryStore,
  DrizzleAskPendingActionStore,
  DrizzleIdempotencyStore,
  DrizzleRateWindowStore,
  DrizzleAskFieldReadStore,
  DrizzleExternalWriteApprovalStore,
  DrizzleMoyskladReadStore,
  DrizzleAskMoyskladNativeStore,
  DrizzleFiscalEvidenceStore,
  DrizzleAskSourceNativeStore,
  MoyskladReadCipher,
  DrizzleCommerceBookStore,
  DrizzleMaxStore,
  DrizzleInboxStore,
  MemoryInboxStore,
  DrizzleMailStore,
  DrizzleTelephonyExtensionStore,
  DrizzleSellerProfileStore,
  MemoryMailStore,
  DrizzleSalesPlanStore,
  MemorySalesPlanStore,
  DrizzleCalendarStore,
  DrizzleCalendarSyncStore,
  MemoryCalendarStore,
  MemoryCalendarSyncStore,
  DrizzleOutreachStore,
  MemoryOutreachStore,
  MemoryTelephonyExtensionStore,
  MemorySellerProfileStore,
  MemoryCommerceBookStore,
  type CommerceBookStore,
  MemoryForecastSnapshotStore,
  MemoryFreeAccessStore,
  MemoryInsightStateStore,
  MemoryAskAeraHistoryStore,
  MemoryAskPendingActionStore,
  DrizzleOnboardingReader,
  DrizzleProfileDirectory,
  DrizzleAutomationRepository,
  DrizzleNotificationStore,
  DrizzleSecuritySettingsStore,
  DrizzleTwoFactorStore,
  DrizzleQuickAccessStore,
  DrizzleTelegramDeliveryStore,
  DrizzleTelegramStore,
  DrizzleReportSubscriptionStore,
  MemoryReportSubscriptionStore,
  TeamDrizzleTenantStore,
  AutomationService,
  type DealAutomationEvent,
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
  DrizzleAiSpendStore,
  type AeraDatabase,
  type WebhookTransport,
  DrizzleServiceKnowledgeStore,
  DrizzleServiceSurveyStore,
  MemoryServiceKnowledgeStore,
  MemoryServiceSurveyStore,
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
import { QuickAccessService, registerQuickAccessPinRoutes } from './quick-access'
import { registerPasskeyRoutes } from './passkeys'
import {
  AUTOMATION_SCHEDULER_ACTOR,
  registerAutomationRoutes,
  writeAutomationAudits,
} from './automation'
import { startAutomationEmailScheduler } from './automation-email-delivery'
import type { BookingNotifier } from './booking-mail'
import { startAutomationResumeScheduler } from './automation-scheduler'
import { startNativeImportProjectionScheduler } from './work-import-reconciler'
import { createHttpsWebhookTransport } from './automation-webhook'
import { BillingPaymentService } from './billing-payments'
import { registerBillingCatalogRoute } from './billing-catalog-route'
import { registerBillingRoutes, type BillingLifecycleStore } from './billing-routes'
import { CallAnalysisStore, callRecordingQueue } from './call-analysis'
import {
  callFollowupTelegramAlerts,
  telegramCallTask,
  registerCallFollowupRoutes,
  startMaxCallFollowupScheduler,
} from './call-followup'
import { clientRiskTelegramAlerts, registerClientRiskRoutes } from './client-risk'
import { startClientRiskScheduler } from './client-risk-scheduler'
import { startTaskReminderScheduler } from './task-reminders'
import { configureNoteMentionNotifier, noteMentionNotifier } from './note-mentions'
import { registerClientRiskSettingsRoutes } from './client-risk-settings'
import { registerCommerceBookRoutes, type CommerceCrmLinks } from './commerce-book'
import { registerCrmRoutes } from './crm'
import { registerInboxRoutes } from './inbox'
import { WazzupLabelInboxProjection, type WazzupLabelInboxReader } from './wazzup-label-inbox'
import { WazzupLabelMessaging, WazzupLabelOutboundFiles } from './wazzup-label-messaging'
import { wazzupLabelConfigFromEnv } from './wazzup-label-oauth'
import {
  optOutContact,
  registerBroadcastRoutes,
  runBroadcastBatch,
  startBroadcastScheduler,
} from './broadcasts'
import { registerMailRoutes, startMailSyncScheduler } from './mail'
import { registerSalesPlanRoutes } from './sales-plans'
import { registerCalendarRoutes } from './calendar'
import type { DavRequester } from './caldav'
import { registerCalendarSyncRoutes, startCalendarSyncScheduler } from './calendar-sync'
import { createIcsFetcher, type IcsFetcher } from './ics-fetch'
import { registerSequenceRoutes, startSequenceScheduler } from './sequences'
import { LiveHub, registerLiveRoutes } from './live-events'
import { LiveCallRegistry, registerTelephonyRoutes } from './telephony'
import { registerSellerProfileRoutes } from './commerce-seller'
import {
  registerRepeatSalesRoutes,
  startRepeatSalesScheduler,
  sweepRepeatSales,
} from './repeat-sales'
import { quoteNoticeText, registerQuoteSignRoutes, type QuoteSignNotice } from './quote-sign'
import type { MailTransport } from './mail-transport'
import type { InboxAdapter, InboxProviderKey } from './inbox-providers'
import { registerRecordAccessRoutes } from './record-access'
import { registerServiceDeskRoutes, type ServiceDeskRouteDeps } from './service-desk'
import { registerServiceKnowledgeRoutes } from './service-knowledge'
import { cloudRuFoundationModelsConfigFromEnv } from './gigachat'
import type { AskChannelModel } from './ask-aera-channel'
import { cloudRuTicketClassifier } from './service-desk-classify'
import { applyAcceptedQuoteToDeal } from './quote-deal'
import { CloudPaymentsClient, type CloudPaymentsConfig } from './cloudpayments'
import { ProdamusClient, type ProdamusConfig } from './prodamus'
import {
  ConsoleVerificationMailer,
  ResendVerificationMailer,
  SmtpVerificationMailer,
} from './email'
import { recordChannelAskSpend, registerEffectiveEntitlementRoutes } from './effective-entitlements'
import { noticedDigestTelegramAlerts } from './ask-agent/noticed'
import { readAskRestResource } from './ask-aera-source-native'
import { registerEmailVerificationRoutes } from './email-verification'
import { registerPlatformRoutes } from './platform'
import { MaxClient } from './max'
import { startMaxDataAlertScheduler } from './max-notifications'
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
import { startTelegramNotificationScheduler } from './telegram-notifications'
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
import {
  crmContactFinder,
  nativeDealAutomation,
  registerNativeRecordRoutes,
} from './native-records'
import { registerSyncedRecordRoutes } from './synced-records'
import { TeamMemoryTenantStore } from './team-memory-store'
import { consoleInviteTransport, type InviteTransport } from './invite-email'
import { TBankClient, type TBankConfig } from './tbank'
import type { OAuthRuntimeConfig } from './oauth'
import { registerTelegramRoutes, type TelegramRuntimeConfig } from './telegram'
import { YooKassaClient, type YooKassaConfig } from './yookassa'

export type BootstrapOptions = {
  now?: () => Date
  /** Shared inbox: public API origin for messenger webhooks and test adapters. */
  inbox?: {
    publicBaseUrl?: string
    adapters?: Partial<Record<InboxProviderKey, InboxAdapter>>
    meta?: { appSecret: string; verifyToken: string }
    /** Test-only authenticated virtual Label Inbox projection. */
    wazzupLabel?: WazzupLabelInboxReader
    /** Test-only provider channels and OAuth send (no external access). */
    labelMessaging?: WazzupLabelMessaging
    /** Test-only store for files sent to Wazzup chats. */
    labelFiles?: WazzupLabelOutboundFiles
  }
  /** Manager mailboxes: test transport instead of real IMAP/SMTP. */
  mailTransport?: MailTransport
  /** Public API origin for open-tracking pixels in letters (tests). */
  mailPublicBaseUrl?: string
  /** Telephony: test fetch for MANGO OFFICE call control. */
  telephonyFetch?: typeof fetch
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
  /**
   * Database for the Free plan's phone verification. With it the bot's /phone flow stores the
   * owner's Telegram-verified phone exactly as production does (`recordOwnerPhone`).
   */
  freePlanDb?: AeraDatabase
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
  classifyTopic?: ServiceDeskRouteDeps['classifyTopic']
  /** Test transport for booking confirmations. */
  bookingNotify?: BookingNotifier
  /** Reads outside iCal calendars (tests pass a stub; default is the pinned HTTPS fetcher). */
  fetchIcs?: IcsFetcher
  davRequester?: DavRequester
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
    metricCrm: crm,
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
  // Deal workflows: the automation service is built further down, so the routes ask for it late.
  let dealEvents: ((workspaceId: string, event: DealAutomationEvent) => Promise<unknown>) | null =
    null
  registerNativeRecordRoutes(app, {
    auth,
    store,
    records: nativeRecords,
    now,
    dealEvents: () => dealEvents,
  })
  const crmService = registerCrmRoutes(app, {
    auth,
    store,
    profiles,
    crm,
    policies: recordAccess,
    now,
  })
  const liveHub = new LiveHub()
  registerLiveRoutes(app, { auth, store, hub: liveHub })
  const demoInboxStore = new MemoryInboxStore()
  const demoInbox = registerInboxRoutes(app, {
    live: liveHub,
    auth,
    store,
    inbox: demoInboxStore,
    onStopWord: async (workspaceId, contactId) =>
      optOutContact(await store.forWorkspace(workspaceId), contactId, 'chat', now().toISOString()),
    vault,
    crm: crmService,
    now,
    ...(options.inbox?.publicBaseUrl ? { publicBaseUrl: options.inbox.publicBaseUrl } : {}),
    ...(options.inbox?.adapters ? { adapters: options.inbox.adapters } : {}),
    ...(options.inbox?.meta ? { meta: options.inbox.meta } : {}),
    ...(options.inbox?.wazzupLabel ? { wazzupLabel: options.inbox.wazzupLabel } : {}),
    ...(options.inbox?.labelMessaging ? { labelMessaging: options.inbox.labelMessaging } : {}),
    ...(options.inbox?.labelFiles ? { labelFiles: options.inbox.labelFiles } : {}),
  })
  registerSalesPlanRoutes(app, {
    auth,
    store,
    plans: new MemorySalesPlanStore(),
    crm: crmService,
    now,
  })
  const demoCalendar = new MemoryCalendarStore()
  const demoCalendarSync = new MemoryCalendarSyncStore()
  registerCalendarSyncRoutes(app, {
    auth,
    store,
    sync: demoCalendarSync,
    calendar: demoCalendar,
    vault,
    fetchIcs: options.fetchIcs ?? createIcsFetcher(),
    ...(options.davRequester ? { dav: options.davRequester } : {}),
    now,
  })
  registerCalendarRoutes(app, {
    auth,
    store,
    calendar: demoCalendar,
    busy: (workspaceId, owners, from, to) =>
      demoCalendarSync.listBlocks(workspaceId, owners, from, to),
    profiles,
    crm: crmService,
    ...(options.bookingNotify ? { notify: options.bookingNotify } : {}),
    now,
  })
  const demoMailStore = new MemoryMailStore()
  const demoMail = registerMailRoutes(app, {
    auth,
    store,
    mail: demoMailStore,
    vault,
    crm: crmService,
    now,
    ...(options.mailTransport ? { transport: options.mailTransport } : {}),
    ...(options.mailPublicBaseUrl ? { publicBaseUrl: options.mailPublicBaseUrl } : {}),
  })
  const demoSequences = registerSequenceRoutes(app, {
    auth,
    store,
    outreach: new MemoryOutreachStore(),
    mail: demoMailStore,
    calendar: demoCalendar,
    profiles,
    crm: crmService,
    send: demoMail.send,
    now,
  })
  const liveCalls = new LiveCallRegistry(Date.now, (workspaceId) =>
    liveHub.publish(workspaceId, { type: 'call' }),
  )
  registerTelephonyRoutes(app, {
    auth,
    store,
    profiles,
    runtime,
    extensions: new MemoryTelephonyExtensionStore(),
    live: liveCalls,
    crm: crmService,
    now,
    ...(options.telephonyFetch ? { fetcher: options.telephonyFetch } : {}),
  })
  const demoSellers = new MemorySellerProfileStore()
  registerSellerProfileRoutes(app, { auth, store, sellers: demoSellers, now })
  registerCallFollowupRoutes(app, { auth, store, crm, now })
  registerStaleDealRoutes(app, { auth, store, now })
  registerMailSlaRoutes(app, { auth, store, now })
  registerDealCycleRoutes(app, { auth, store, now })
  registerChainAuditRoutes(app, { auth, store, now })
  registerRecordAccessRoutes(app, { auth, store, policies: recordAccess, now })
  const serviceExtras = registerServiceKnowledgeRoutes(app, {
    auth,
    store,
    desk: serviceDesk,
    kb: new MemoryServiceKnowledgeStore(),
    surveys: new MemoryServiceSurveyStore(),
    now,
  })
  registerServiceDeskRoutes(app, {
    auth,
    store,
    profiles,
    desk: serviceDesk,
    now,
    onSolved: serviceExtras.onSolved,
    ...(options.classifyTopic ? { classifyTopic: options.classifyTopic } : {}),
  })
  registerPlatformRoutes(app, { auth, store, profiles, now })
  registerEmailVerificationRoutes(app, { auth, now })
  registerSecuritySettingsRoutes(app, { auth, settings: securitySettings, now })
  registerTwoFactorRoutes(app, { auth, twoFactor, now })
  const demoNotifications = new NotificationCenter(
    new MemoryNotificationStore(),
    options.credentialsKeyBase64,
    now,
  )
  registerNotificationRoutes(app, { auth, center: demoNotifications, now })
  registerAutomationRoutes(app, {
    auth,
    store: runtime.store,
    now,
    service: ((service: AutomationService) => {
      dealEvents = (workspaceId, event) => service.dispatchDealEvent(workspaceId, event)
      return service
    })(
      new AutomationService(
        new MemoryAutomationRepository({
          work: async (workspaceId) => (await runtime.store.forWorkspace(workspaceId)).work(),
        }),
        now,
        () => `auto_${randomUUID()}`,
        () => randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''),
        options.webhookTransport ?? createHttpsWebhookTransport(),
        {
          isActiveMember: activeMember(runtime.store),
          deals: nativeDealAutomation(nativeRecords, store, now),
        },
      ),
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
    askCrm: crm,
    askAccessPolicies: recordAccess,
    askOwnerName: async (userId: string) => (await profiles.getUser(userId))?.displayName ?? null,
    askHistory: new MemoryAskAeraHistoryStore(),
    askActions: new MemoryAskPendingActionStore(),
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
  registerRepeatSalesRoutes(app, { auth, store, crm: crmService, now })
  const demoBroadcastDeps = {
    auth,
    store,
    crm: crmService,
    mailSend: demoMail.send,
    mail: demoMailStore,
    messenger: demoInbox.sendToContact,
    inbox: demoInboxStore,
    siteOrigin: 'https://aera-platform.ru',
    now,
  }
  registerBroadcastRoutes(app, demoBroadcastDeps)
  registerQuoteSignRoutes(app, {
    auth,
    store,
    commerce: commerceBook,
    sellers: demoSellers,
    crm: commerceCrm(crm, nativeRecords, now),
    notify: quoteNotifier(demoNotifications),
    now,
  })
  const clientRiskDeps = {
    commerce: commerceBook,
    crm,
    desk: serviceDesk,
    policies: recordAccess,
  }
  registerClientRiskRoutes(app, { auth, store, ...clientRiskDeps, now })
  registerClientRiskSettingsRoutes(app, { auth, store, now })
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
            send:
              options.reportSender ??
              telegramReportSender(options.telegram.botToken, { deliveredMark: true }),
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
      ...(options.freePlanDb
        ? {
            verifyPhone: (input: Parameters<typeof recordOwnerPhone>[1]) =>
              recordOwnerPhone(options.freePlanDb!, input),
          }
        : {}),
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
  return {
    app,
    runtime,
    auth,
    registry,
    dataset,
    reports,
    telegramStore,
    liveCalls,
    runSequences: demoSequences.runDue,
    /** One repeat-sales sweep of a workspace (the scheduler runs only in production). */
    runBroadcasts: async (workspaceId: string) =>
      runBroadcastBatch(demoBroadcastDeps, await store.forWorkspace(workspaceId), now()),
    runRepeatSales: async (workspaceId: string) =>
      sweepRepeatSales({
        repo: await store.forWorkspace(workspaceId),
        crm: crmService,
        now: now(),
      }),
    syncIdle: () => drain,
  }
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
    /** Public API origin for shared-inbox messenger webhooks. */
    inboxPublicBaseUrl?: string
    inboxMeta?: { appSecret: string; verifyToken: string }
    oauth?: OAuthRuntimeConfig
    yookassa?: YooKassaConfig
    tbank?: TBankConfig
    cloudPayments?: CloudPaymentsConfig
    prodamus?: ProdamusConfig
    checkout?: RevenueControlCheckoutSource
    verificationMailer?: VerificationMailer
    loginAlertTransport?: LoginAlertTransport
    inviteTransport?: InviteTransport
    onboardingReader?: OnboardingReader
    billingReader?: BillingReader
    database?: { db: AeraDatabase; close: () => Promise<void> }
    webhookTransport?: WebhookTransport
    classifyTopic?: ServiceDeskRouteDeps['classifyTopic']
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
  // Website-only, server-controlled release switch: Core can migrate before Website is deployed.
  const quick = new QuickAccessService(
    new DrizzleQuickAccessStore(pg.db),
    config.credentialsKeyBase64,
    { now, enforce: process.env['AERA_QUICK_ACCESS_ENFORCED'] === 'true' },
  )
  quick.authSession = (sessionId) => authStore.getSession(sessionId)
  const auth = new AuthService(
    new PasswordIdentityProvider(authStore, {
      now,
      ...(options.scrypt ? { scrypt: options.scrypt } : {}),
    }),
    authStore,
    {
      now,
      registrationOpen: config.auth.registrationOpen,
      quickAccessGuard: quick,
      secondFactor: twoFactor,
      ...(verificationMailer ? { verificationMailer } : {}),
    },
  )
  const onboardingReader = options.onboardingReader ?? new DrizzleOnboardingReader(pg.db)
  const billingReader = options.billingReader ?? new DrizzleBillingReader(pg.db)
  const aiRequests = new DrizzleAiRequestMeter(pg.db)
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
  // The existing encrypted, owner-consented archive supplies metadata only to Ask.
  const moyskladArchiveCipher =
    process.env['AERA_MOYSKLAD_ARCHIVE_ENABLED'] === 'true'
      ? new MoyskladReadCipher(config.credentialsKeyBase64)
      : undefined
  const moyskladArchive = moyskladArchiveCipher
    ? new DrizzleMoyskladReadStore(pg.db, moyskladArchiveCipher)
    : undefined
  const askMoyskladNative = moyskladArchiveCipher
    ? new DrizzleAskMoyskladNativeStore(pg.db, moyskladArchiveCipher)
    : undefined
  // Safe REST GET resources share one consent authority; disabled until
  // provider-specific security acceptance and separately authorized deployment.
  const askSourceNative =
    process.env['AERA_ASK_REST_NATIVE_ENABLED'] === 'true'
      ? new DrizzleAskSourceNativeStore(pg.db)
      : undefined
  // Default OFF. The vendor publishes a placeholder API hostname. Only an
  // operator-approved 1-ofd.ru origin may receive an owner's one-shot API key.
  const fiscalOrigin = process.env['AERA_FIRST_OFD_API_ORIGIN']?.trim()
  const fiscalEnabled = process.env['AERA_FIRST_OFD_READ_ENABLED'] === 'true'
  if (
    fiscalEnabled &&
    (!fiscalOrigin || !/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.1-ofd\.ru$/i.test(fiscalOrigin))
  ) {
    throw new Error('First OFD read requires a trusted, verified 1-ofd.ru API origin')
  }
  const firstOfdFiscal =
    fiscalEnabled && fiscalOrigin
      ? { store: new DrizzleFiscalEvidenceStore(pg.db), apiOrigin: fiscalOrigin }
      : undefined
  const app = createApp({
    metricCrm: crm,
    runtime,
    auth,
    now,
    nativeRecords,
    serviceDesk,
    quickAccessRequestProof: (authorization, deviceProof, path, method) =>
      quick.requireRequestProof(auth, authorization, deviceProof, path, method),
    ...(moyskladArchive ? { moyskladArchive } : {}),
    ...(firstOfdFiscal ? { firstOfdFiscal } : {}),
    ...(askMoyskladNative ? { askMoyskladNative } : {}),
    // Core #348 reviewed CRM writes: off until security and legal review (runtime.env flag).
    ...(process.env['AERA_CRM_WRITES_ENABLED'] === 'true'
      ? { crmActions: new DrizzleExternalWriteApprovalStore(pg.db) }
      : {}),
    ...(loginAlerts ? { onLogin: (event) => void loginAlerts.notify(event) } : {}),
    ...(options.buildSha ? { buildSha: options.buildSha } : {}),
    trackingSites: new Map(),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
    onboarding: onboardingReader,
    billing: billingReader,
    ...(salesMail ? { salesMail } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
    callRecordings: callRecordingQueue(callAnalysis),
  })
  const inviteTransport = options.inviteTransport ?? loginAlertTransport
  const profiles = new DrizzleProfileDirectory(pg.db)
  const askCloudRu = cloudRuFoundationModelsConfigFromEnv(process.env)
  // Telegram and MAX answer with the model like the cabinet's Ask (user decision 12.11.2026).
  const askModel: AskChannelModel | undefined = askCloudRu
    ? {
        cloudRu: askCloudRu,
        ...(moyskladArchive ? { productReader: moyskladArchive } : {}),
        crmReader: crm,
        accessPolicies: recordAccess,
        ownerName: async (userId: string) => (await profiles.getUser(userId))?.displayName ?? null,
        onUsage: recordChannelAskSpend,
      }
    : undefined
  registerSyncedRecordRoutes(app, { auth, store })
  // Deal workflows: the automation service is built further down, so the routes ask for it late.
  let dealEvents: ((workspaceId: string, event: DealAutomationEvent) => Promise<unknown>) | null =
    null
  registerNativeRecordRoutes(app, {
    auth,
    store,
    records: nativeRecords,
    now,
    recordLimits: async (workspaceId, at) => {
      const terms = await aiRequests.planTerms(workspaceId, at)
      return terms
        ? { contacts: terms.contacts, openDeals: terms.openDeals, pipelines: terms.pipelines }
        : null
    },
    dealEvents: () => dealEvents,
    unsorted: { mail: new DrizzleMailStore(pg.db), findContact: crmContactFinder(pg.db) },
  })
  registerTeamRoutes(app, {
    auth,
    store,
    profiles,
    now,
    seatCap: async (workspaceId, at) => {
      const terms = await aiRequests.planTerms(workspaceId, at)
      return terms?.plan === 'FREE' ? terms.seats : null
    },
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
  const crmService = registerCrmRoutes(app, {
    auth,
    store,
    profiles,
    crm,
    policies: recordAccess,
    now,
    pipelineLimit: async (workspaceId, at) =>
      (await aiRequests.planTerms(workspaceId, at))?.pipelines ?? null,
  })
  const liveHub = new LiveHub()
  registerLiveRoutes(app, { auth, store, hub: liveHub })
  const prodInboxStore = new DrizzleInboxStore(pg.db)
  const prodInbox = registerInboxRoutes(app, {
    live: liveHub,
    idempotency: new DrizzleIdempotencyStore(pg.db),
    auth,
    store,
    inbox: prodInboxStore,
    wazzupLabel: new WazzupLabelInboxProjection(store, config.credentialsKeyBase64, crmService),
    ...(wazzupLabelConfigFromEnv(process.env)
      ? {
          labelMessaging: new WazzupLabelMessaging(
            runtime,
            wazzupLabelConfigFromEnv(process.env)!,
            config.credentialsKeyBase64,
          ),
          labelFiles: new WazzupLabelOutboundFiles(config.credentialsKeyBase64, now),
        }
      : {}),
    onStopWord: async (workspaceId, contactId) =>
      optOutContact(await store.forWorkspace(workspaceId), contactId, 'chat', now().toISOString()),
    vault: new CredentialVault({ keyBase64: config.credentialsKeyBase64 }),
    crm: crmService,
    now,
    ...(options.inboxPublicBaseUrl ? { publicBaseUrl: options.inboxPublicBaseUrl } : {}),
    ...(options.inboxMeta ? { meta: options.inboxMeta } : {}),
  })
  registerSalesPlanRoutes(app, {
    auth,
    store,
    plans: new DrizzleSalesPlanStore(pg.db),
    crm: crmService,
    now,
  })
  const prodCalendar = new DrizzleCalendarStore(pg.db)
  const prodCalendarSync = new DrizzleCalendarSyncStore(pg.db)
  const calendarSync = registerCalendarSyncRoutes(app, {
    auth,
    store,
    sync: prodCalendarSync,
    calendar: prodCalendar,
    vault: new CredentialVault({ keyBase64: config.credentialsKeyBase64 }),
    fetchIcs: createIcsFetcher(),
    now,
  })
  const stopCalendarSync = startCalendarSyncScheduler(calendarSync.runDue)
  const bookingFrom = config.email?.from
  registerCalendarRoutes(app, {
    auth,
    store,
    calendar: prodCalendar,
    busy: calendarSync.busy,
    profiles,
    crm: crmService,
    ...(salesMail && bookingFrom
      ? {
          notify: async ({ workspaceId, to, replyTo, subject, text, calendar }) => {
            await salesMail({
              workspaceId,
              from: bookingFrom,
              to,
              subject,
              text,
              ...(replyTo ? { replyTo } : {}),
              ...(calendar ? { calendar } : {}),
            })
          },
        }
      : {}),
    ...(config.email?.verifyUrl
      ? { cabinetUrl: new URL('/sales/calendar', config.email.verifyUrl).toString() }
      : {}),
    now,
  })
  const prodMailStore = new DrizzleMailStore(pg.db)
  const prodMail = registerMailRoutes(app, {
    auth,
    store,
    mail: prodMailStore,
    vault: new CredentialVault({ keyBase64: config.credentialsKeyBase64 }),
    crm: crmService,
    now,
    ...(options.inboxPublicBaseUrl ? { publicBaseUrl: options.inboxPublicBaseUrl } : {}),
  })
  const stopMailSync = startMailSyncScheduler(prodMail.syncAll)
  const prodSequences = registerSequenceRoutes(app, {
    auth,
    store,
    outreach: new DrizzleOutreachStore(pg.db),
    mail: prodMailStore,
    calendar: prodCalendar,
    profiles,
    crm: crmService,
    send: prodMail.send,
    now,
  })
  const stopSequences = startSequenceScheduler(prodSequences.runDue)
  const liveCalls = new LiveCallRegistry(Date.now, (workspaceId) =>
    liveHub.publish(workspaceId, { type: 'call' }),
  )
  registerTelephonyRoutes(app, {
    auth,
    store,
    profiles,
    runtime,
    extensions: new DrizzleTelephonyExtensionStore(pg.db),
    live: liveCalls,
    crm: crmService,
    now,
  })
  const sellerProfiles = new DrizzleSellerProfileStore(pg.db)
  registerSellerProfileRoutes(app, {
    auth,
    store,
    sellers: sellerProfiles,
    now,
  })
  registerCallFollowupRoutes(app, { auth, store, crm, now })
  registerStaleDealRoutes(app, { auth, store, now })
  registerMailSlaRoutes(app, { auth, store, now })
  registerDealCycleRoutes(app, { auth, store, now })
  registerChainAuditRoutes(app, { auth, store, now })
  registerRecordAccessRoutes(app, { auth, store, policies: recordAccess, now })
  const cloudRu = cloudRuFoundationModelsConfigFromEnv(process.env)
  const classifyTopic =
    options.classifyTopic ??
    (cloudRu
      ? cloudRuTicketClassifier({
          config: cloudRu,
          spend: new DrizzleAiSpendStore(pg.db),
          now,
        })
      : undefined)
  const serviceExtras = registerServiceKnowledgeRoutes(app, {
    auth,
    store,
    desk: serviceDesk,
    kb: new DrizzleServiceKnowledgeStore(pg.db),
    surveys: new DrizzleServiceSurveyStore(pg.db),
    now,
  })
  registerServiceDeskRoutes(app, {
    auth,
    store,
    profiles,
    desk: serviceDesk,
    now,
    onSolved: serviceExtras.onSolved,
    ...(classifyTopic ? { classifyTopic } : {}),
  })
  registerEmailVerificationRoutes(app, { auth, now })
  registerSecuritySettingsRoutes(app, { auth, settings: securitySettings, now })
  registerQuickAccessPinRoutes(app, { auth, quick })
  registerPasskeyRoutes(app, {
    auth,
    quick,
    store: quick.store,
    now,
    ...(loginAlerts
      ? {
          onLogin: (event) => {
            void loginAlerts.notify(event)
          },
        }
      : {}),
  })
  registerTwoFactorRoutes(app, { auth, twoFactor, now })
  const notificationStore = new DrizzleNotificationStore(pg.db)
  const notifications = new NotificationCenter(notificationStore, config.credentialsKeyBase64, now)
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
      deals: nativeDealAutomation(nativeRecords, store, now),
    },
  )
  dealEvents = (workspaceId, event) => automationService.dispatchDealEvent(workspaceId, event)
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
  const stopAppNotifications = startAppNotificationScheduler({
    tenantStore: runtime.store,
    center: notifications,
    billing: billingReader,
    onboarding: onboardingReader,
    now,
  })
  const billingStore = new DrizzleBillingStore(pg.db)
  const lifecycle = new DrizzleBillingLifecycleStore(pg.db)
  const historicalBilling = options.yookassa
    ? new BillingPaymentService(billingStore, new YooKassaClient(options.yookassa), now, lifecycle)
    : undefined
  const revenuePayments =
    options.tbank || options.cloudPayments || options.prodamus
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
          ...(options.prodamus ? { prodamus: new ProdamusClient(options.prodamus) } : {}),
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
    freeAccess: new DrizzleFreeAccessStore(pg.db),
    insightStates: new DrizzleInsightStateStore(pg.db),
    forecastSnapshots: new DrizzleForecastSnapshotStore(pg.db),
    askHistory: new DrizzleAskAeraHistoryStore(pg.db),
    askActions: new DrizzleAskPendingActionStore(pg.db),
    askRateWindows: new DrizzleRateWindowStore(pg.db),
    // The «AERA заметила» digest goes out through the linked Telegram bot only (MAX has no
    // extra-alert source yet).
    noticedDigestChannels: async (userId, workspaceId) => {
      const account = await prodTelegramStore?.getAccountByUserId(userId)
      return account?.workspaceId === workspaceId && account.notificationsEnabled
        ? ['telegram']
        : []
    },
    askFieldReader: new DrizzleAskFieldReadStore(pg.db),
    ...(askSourceNative
      ? {
          sourceNativeGrants: askSourceNative,
          sourceNativeRead: ({ repo, actorId, args }) =>
            readAskRestResource({
              repo,
              actorId,
              args,
              deps: {
                runtime,
                grantStore: askSourceNative,
                policy: config.restEgress,
                now,
                ...(options.oauth?.clients ? { oauthClients: options.oauth.clients } : {}),
              },
            }),
        }
      : {}),
    ...(askMoyskladNative ? { askMoyskladNative } : {}),
    ...(moyskladArchive
      ? { moyskladScopeReader: moyskladArchive, askProductFacts: moyskladArchive }
      : {}),
    askCrm: crm,
    askAccessPolicies: recordAccess,
    askOwnerName: async (userId: string) => (await profiles.getUser(userId))?.displayName ?? null,
    checkout,
    paymentsEnabled: options.yookassa !== undefined,
    now,
  })
  registerBillingCatalogRoute(app, {
    read: (at, currency) => readOnSaleCatalog(pg.db, at, currency),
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
  const commerceBook = new DrizzleCommerceBookStore(pg.db)
  registerCommerceBookRoutes(app, {
    auth,
    store: runtime.store,
    commerce: commerceBook,
    now,
    crm: commerceCrm(crm, nativeRecords, now),
  })
  registerRepeatSalesRoutes(app, { auth, store: runtime.store, crm: crmService, now })
  const prodBroadcastDeps = {
    auth,
    store: runtime.store,
    crm: crmService,
    mailSend: prodMail.send,
    mail: prodMailStore,
    messenger: prodInbox.sendToContact,
    inbox: prodInboxStore,
    siteOrigin: new URL(config.email?.verifyUrl ?? 'https://aera-platform.ru/').origin,
    now,
    log: (message: string, fields: Record<string, unknown>) => console.warn(message, fields),
  }
  registerBroadcastRoutes(app, prodBroadcastDeps)
  const stopBroadcasts = startBroadcastScheduler({ ...prodBroadcastDeps, tenants: runtime.store })
  const stopRepeatSales = startRepeatSalesScheduler({
    tenants: runtime.store,
    crm: crmService,
    now,
    log: (message, fields) => console.warn(message, fields),
  })
  registerQuoteSignRoutes(app, {
    auth,
    store: runtime.store,
    commerce: commerceBook,
    sellers: sellerProfiles,
    crm: commerceCrm(crm, nativeRecords, now),
    notify: quoteNotifier(notifications),
    now,
  })
  const clientRiskDeps = {
    commerce: commerceBook,
    crm,
    desk: serviceDesk,
    policies: recordAccess,
  }
  registerClientRiskRoutes(app, { auth, store: runtime.store, ...clientRiskDeps, now })
  registerClientRiskSettingsRoutes(app, { auth, store: runtime.store, now })
  const stopClientRisk = startClientRiskScheduler({
    tenantStore: runtime.store,
    center: notifications,
    ...clientRiskDeps,
    isFrozen,
    now,
  })
  configureNoteMentionNotifier(
    noteMentionNotifier({ db: pg.db, tenantStore: runtime.store, center: notifications }),
  )
  const stopTaskReminders = startTaskReminderScheduler({
    db: pg.db,
    tenantStore: runtime.store,
    center: notifications,
    isFrozen,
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
    ...(salesMail && config.email?.provider === 'smtp'
      ? {
          email: {
            users: authStore,
            mail: salesMail,
            from: config.email.from,
          },
        }
      : {}),
    ...(prodTelegramStore && options.telegram
      ? {
          telegram: {
            accounts: prodTelegramStore,
            send: telegramReportSender(options.telegram.botToken, { deliveredMark: true }),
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
  }
  registerReportSubscriptionRoutes(app, { ...reportDeps, auth })
  const reportScheduler = startReportScheduler(reportDeps)
  const stopMaxCallFollowup =
    prodMaxStore && maxClient
      ? startMaxCallFollowupScheduler({
          tenantStore: runtime.store,
          crm,
          maxStore: prodMaxStore,
          send: (chatId, text) => maxClient.sendText(chatId, text),
          now,
          isFrozen,
        })
      : undefined

  const stopMaxDataAlerts =
    prodMaxStore && maxClient
      ? startMaxDataAlertScheduler({
          tenantStore: runtime.store,
          maxStore: prodMaxStore,
          send: (chatId, text) => maxClient.sendText(chatId, text),
          isUserActive: (userId) => auth.isUserActive(userId),
          shouldNotify: async (userId) => {
            const settings = await notificationStore.getSettings(userId)
            return settings.channelMax && settings.dataProblems
          },
          isFrozen,
          now,
        })
      : undefined

  let stopTelegramNotifications: (() => void) | undefined
  if (options.telegram && prodTelegramStore) {
    const telegramStore = prodTelegramStore
    const callAlerts = callFollowupTelegramAlerts(crm, now)
    const churnRiskAlerts = clientRiskTelegramAlerts(clientRiskDeps, now)
    const staleDealAlerts = staleDealTelegramAlerts(now)
    // «AERA заметила»: off for everyone until a person turns it on.
    const noticedDigestAlerts = noticedDigestTelegramAlerts({
      invoices: (workspaceId) => commerceBook.all(workspaceId, 'invoice'),
    })
    registerTelegramExperience(app, options.telegram, telegramStore)
    registerTelegramRoutes(app, {
      runtime,
      auth,
      telegramStore,
      config: options.telegram,
      now,
      aiRequests,
      ...(askModel ? { askModel } : {}),
      isFrozen,
      verifyPhone: (input) => recordOwnerPhone(pg.db, input),
      callTask: telegramCallTask(runtime.store, crm, now),
    })
    stopTelegramNotifications = startTelegramNotificationScheduler({
      tenantStore: runtime.store,
      telegramStore,
      isUserActive: (userId) => auth.isUserActive(userId),
      deliveryStore: new DrizzleTelegramDeliveryStore(pg.db),
      config: options.telegram,
      now,
      isFrozen,
      extraAlerts: async (input) => [
        ...(await callAlerts(input)),
        ...(await churnRiskAlerts(input)),
        ...(await staleDealAlerts(input)),
        ...(await noticedDigestAlerts(input)),
      ],
    })
  }

  const nativeImportProjectionScheduler = startNativeImportProjectionScheduler(
    runtime.store,
    nativeRecords,
    async (actorId) => {
      const actor = await authStore.getUser(actorId)
      return Boolean(actor && !actor.disabledAt && actor.emailVerifiedAt)
    },
    now,
    60_000,
    async (workspaceId) => !(await isFrozen(workspaceId)),
  )

  return {
    app,
    runtime,
    auth,
    registry,
    liveCalls,
    askModel,
    close: async () => {
      stopTelegramNotifications?.()
      stopMaxCallFollowup?.()
      stopMaxDataAlerts?.()
      stopClientRisk()
      stopRepeatSales()
      stopBroadcasts()
      stopTaskReminders()
      configureNoteMentionNotifier(null)
      stopMailSync()
      stopSequences()
      stopCalendarSync()
      stopAutomationEmail?.()
      stopAppNotifications()
      await reportScheduler.stop()
      await automationResume.stop()
      await nativeImportProjectionScheduler.stop()
      await pg.close()
    },
  }
}

/** Tells the quote owner that the client opened, signed or declined a quote sent by link. */
function quoteNotifier(center: NotificationCenter) {
  return async (notice: QuoteSignNotice) => {
    const text = quoteNoticeText(notice)
    await center.notify({
      userId: notice.userId,
      workspaceId: notice.workspaceId,
      kind: 'signal',
      title: text.title,
      body: text.body,
      link: notice.dealId ? `/records/deals/${notice.dealId}` : '/money',
      dedupKey: `quote:${notice.quoteId}:${notice.kind}`,
      urgent: notice.kind !== 'opened',
    })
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
