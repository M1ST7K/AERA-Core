import { serve } from '@hono/node-server'
import type { AuthService, PasswordResetMailer } from '@aera/auth'
import {
  createPostgresDb,
  DrizzleAiRequestMeter,
  DrizzleAiSpendStore,
  DrizzleAuthStore,
  DrizzleBillingReader,
  DrizzleCalendarStore,
  DrizzleMaxStore,
  DrizzleTelegramStore,
  DrizzleNotificationStore,
  DrizzleOnboardingReader,
  MemoryMaxStore,
  MemoryMcpPiiSettingsStore,
  MemoryMcpOAuthStore,
  DrizzleMcpOAuthStore,
  DrizzleMoyskladReadStore,
  DrizzleMoyskladVendorStore,
  DrizzleBitrix24InstallStore,
  MoyskladReadCipher,
  MoyskladVendorTokenCipher,
  type McpOAuthStore,
  MemoryWorkspaceApiKeyStore,
  DrizzleMcpPiiSettingsStore,
  PostgresWorkspaceApiKeyStore,
  type McpPiiSettingsStore,
  type MaxStore,
  type NotificationStore,
} from '@aera/db'
import { resolveWorkspaceFreeze, type AiRequestMeter } from '@aera/domain'
import { safeGetBytes } from '@aera/connector-rest'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import {
  aiQuotaTelegramAlerts,
  aiUnitPricesFromEnv,
  operatorUserIdsFromEnv,
  registerAiUsageRoutes,
  startAiQuotaNotificationScheduler,
} from './ai-spend'
import { registerAmmaAgentRoutes } from './amma-agent-routes'
import { registerApiKeyRoutes } from './api-key-routes'
import { registerAskAeraVoiceRoutes } from './ask-aera-voice'
import { WorkspaceApiKeyService } from './api-keys'
import type { AskChannelModel } from './ask-aera-channel'
import { bootstrapDemoApi, bootstrapProductionApi } from './bootstrap'
import { inboxMetaConfig, inboxWebhookOrigin } from './inbox-config'
import {
  CallAnalysisStore,
  CloudRuCallAi,
  registerCallAnalysisRoutes,
  startCallAnalysisScheduler,
} from './call-analysis'
import {
  emailNoticeChannel,
  emailSend,
  maxNoticeChannel,
  telegramTrialNoticeChannel,
} from './channels'
import { loadApiConfig } from './config'
import { configureEffectiveEntitlementAiSpend } from './effective-entitlements'
import { registerGoogleAnalyticsBrowserRoutes } from './google-analytics-browser'
import { registerMangoCallAnalysisRoutes } from './mango-call-analysis'
import { registerZadarmaRoutes } from './telephony-zadarma'
import {
  MANGO_OFFICE_PROVIDER_KEY,
  downloadMangoRecording,
  mangoCredentials,
  parseMangoRecordingRef,
} from './mango-office'
import { configureMaxCommands, configureMaxWebhook, MaxClient, registerMaxRoutes } from './max'
import { loadMaxRuntimeConfig } from './max-config'
import { registerMcpRoutes } from './mcp'
import {
  loadMcpOAuthConfig,
  MCP_RESOURCE_PATH,
  mcpOAuthWellKnown,
  mcpResourceMetadataUrl,
  registerMcpOAuthRoutes,
} from './mcp-oauth'
import { registerMcpPiiRoutes } from './mcp-pii-routes'
import { registerNoticeChannelRoutes, startNoticeChannelRuntime } from './notice-channel-runtime'
import { telegramReportSender } from './report-subscriptions'
import { NotificationCenter } from './notifications'
import {
  ConsolePasswordResetMailer,
  ResendPasswordResetMailer,
  SmtpPasswordResetMailer,
} from './password-reset-email'
import { registerPasswordResetRoutes } from './password-reset'
import { requireProductAccess } from './product-access'
import { configureCallAnalysisReportStats } from './report-subscriptions'
import { loadRevenueControlPaymentProviderConfig } from './revenue-control-payment-config'
import { createSalesMail } from './sales-mail'
import { configureTelegramExperience } from './telegram-experience'
import { configureTelegramBot } from './telegram'
import { configureTelegramExtraAlerts } from './telegram-notifications'
import { loadCallScript } from './call-script'
import { loadMoyskladVendorConfig } from './moysklad-vendor-auth'
import { registerMoyskladVendorIngress } from './moysklad-vendor-ingress'
import { registerBitrix24InstallRoutes } from './bitrix24-install-routes'
import { registerMoyskladVendorOwnerRoutes } from './moysklad-vendor-owner-routes'
import { startMoyskladVendorActivation } from './moysklad-vendor-activation'
import { sendTelegramWithLink, startFollowupScheduler } from './followups'
import { startTelegramPolling } from './telegram-polling'
import { loadYooKassaConfig } from './yookassa-config'
import { wazzupLabelConfigFromEnv } from './wazzup-label-oauth'
import { WazzupLabelInboxProjection } from './wazzup-label-inbox'
import { WazzupLabelMessaging } from './wazzup-label-messaging'
import { registerWazzupLabelRoutes } from './wazzup-label-routes'
import { startWazzupLabelWebhookRunner } from './wazzup-label-webhook-queue'

const config = loadApiConfig(process.env)
const maxConfig = loadMaxRuntimeConfig(process.env, config.mode === 'production')
const mcpOAuthConfig = loadMcpOAuthConfig(process.env, config.mode === 'production')
const inboxPublicBaseUrl = inboxWebhookOrigin([
  process.env['AERA_INBOX_PUBLIC_BASE_URL'],
  mcpOAuthConfig?.issuer,
  process.env['TELEGRAM_PUBLIC_BASE_URL'],
  maxConfig?.publicBaseUrl,
])
const inboxMeta = inboxMetaConfig(process.env)
let close: (() => Promise<void>) | undefined
let closeMachineDb: (() => Promise<void>) | undefined
let stopPolling: (() => Promise<void>) | undefined
let stopMoyskladVendorActivation: (() => void) | undefined
let stopCallAnalysis: (() => Promise<void>) | undefined
let stopAiQuotaNotifications: (() => void) | undefined
let stopNoticeChannels: (() => Promise<void>) | undefined
let stopWazzupWebhookRunner: (() => Promise<void>) | undefined
let wakeWazzupWebhook: ((workspaceId: string, connectionId: string) => void) | undefined
let app
let auth: AuthService
let runtime: IntegrationRuntime
let passwordResetMailer: PasswordResetMailer | undefined
let machineKeys: WorkspaceApiKeyService
let mcpPii: McpPiiSettingsStore
let mcpOAuthStore: McpOAuthStore
let machineMoyskladScopeReader: DrizzleMoyskladReadStore | undefined
let machineAiRequests: AiRequestMeter | undefined
let machineIsFrozen: ((workspaceId: string) => Promise<boolean>) | undefined
let machineRequireWriteAccess: ((workspaceId: string) => Promise<void>) | undefined
let maxStore: MaxStore
let askModel: AskChannelModel | undefined
let noticeStore: NotificationStore | undefined

if (config.mode === 'production') {
  const yookassa = loadYooKassaConfig(process.env)
  const revenuePayments = loadRevenueControlPaymentProviderConfig(process.env)
  const ctx = await bootstrapProductionApi(config.production, {
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    ...(config.telegram ? { telegram: config.telegram } : {}),
    ...(maxConfig ? { max: maxConfig } : {}),
    ...(inboxPublicBaseUrl ? { inboxPublicBaseUrl } : {}),
    ...(inboxMeta ? { inboxMeta } : {}),
    ...(config.oauth ? { oauth: config.oauth } : {}),
    ...(yookassa ? { yookassa } : {}),
    ...(revenuePayments.tbank ? { tbank: revenuePayments.tbank } : {}),
    ...(revenuePayments.cloudPayments ? { cloudPayments: revenuePayments.cloudPayments } : {}),
    ...(revenuePayments.prodamus ? { prodamus: revenuePayments.prodamus } : {}),
  })
  app = ctx.app
  auth = ctx.auth
  runtime = ctx.runtime
  close = ctx.close
  askModel = ctx.askModel
  const machineDb = createPostgresDb(config.production.databaseUrl)
  closeMachineDb = machineDb.close
  machineKeys = new WorkspaceApiKeyService(new PostgresWorkspaceApiKeyStore(machineDb.db))
  mcpPii = new DrizzleMcpPiiSettingsStore(machineDb.db)
  mcpOAuthStore = new DrizzleMcpOAuthStore(machineDb.db)
  // Bitrix24 install events are NOT tenant OAuth. Encrypted per-member grants
  // are stored before any separately owner-consented workspace connection.
  const bitrixMarketApp = config.oauth?.clients.bitrix24
  if (bitrixMarketApp) {
    registerBitrix24InstallRoutes(app, {
      clientId: bitrixMarketApp.clientId,
      store: new DrizzleBitrix24InstallStore(machineDb.db, config.production.credentialsKeyBase64),
    })
  }
  // Provider-signed Vendor lifecycle; no workspace claim or worker scope is
  // granted by this route. Disabled unless the exact 3/3 server-only config is present.
  const moyskladVendor = loadMoyskladVendorConfig(process.env)
  if (moyskladVendor) {
    const store = new DrizzleMoyskladVendorStore(
      machineDb.db,
      new MoyskladVendorTokenCipher(config.production.credentialsKeyBase64),
    )
    registerMoyskladVendorIngress(app, { config: moyskladVendor, store })
    registerMoyskladVendorOwnerRoutes(app, {
      config: moyskladVendor,
      store,
      auth,
      runtime,
      restEgress: config.production.restEgress,
    })
    stopMoyskladVendorActivation = startMoyskladVendorActivation(store, moyskladVendor)
  }
  // Official Wazzup Label customer OAuth; no White Label /accounts or /channels.
  // Fail closed on partially staged partner runtime. API-only secrets; no worker mount.
  const wazzupLabel = wazzupLabelConfigFromEnv(process.env)
  if (wazzupLabel) {
    if (!config.oauth?.stateSecret)
      throw new Error('Wazzup Label requires AERA OAuth state signing secret')
    const labelRoutes = registerWazzupLabelRoutes(app, {
      auth,
      runtime,
      config: wazzupLabel,
      stateSecret: config.oauth.stateSecret,
      credentialsKeyBase64: config.production.credentialsKeyBase64,
      onWebhookQueued: (workspaceId, connectionId) =>
        wakeWazzupWebhook?.(workspaceId, connectionId),
      api: new WazzupLabelMessaging(runtime, wazzupLabel, config.production.credentialsKeyBase64),
      recipients: new WazzupLabelInboxProjection(
        runtime.store as unknown as ConstructorParameters<typeof WazzupLabelInboxProjection>[0],
        config.production.credentialsKeyBase64,
      ),
      // Active members with their names, mirrored as Wazzup users (WL-08).
      members: async (workspaceId) => {
        const repo = (await runtime.store.forWorkspace(workspaceId)) as Partial<{
          listTeamMemberships: () => Promise<
            Array<{ userId: string; role: 'owner' | 'admin' | 'member'; status: string }>
          >
        }>
        const memberships = (await repo.listTeamMemberships?.()) ?? []
        const people = await Promise.all(
          memberships
            .filter((membership) => membership.status === 'active')
            .map(async (membership) => {
              const user = await auth.store.getUser(membership.userId)
              return user && !user.disabledAt
                ? [{ userId: membership.userId, name: user.displayName, role: membership.role }]
                : []
            }),
        )
        return people.flat()
      },
    })
    const runner = startWazzupLabelWebhookRunner(
      runtime,
      labelRoutes.queue,
      labelRoutes.processPending,
      (reason) => console.warn('[wazzup-label] ' + reason),
    )
    wakeWazzupWebhook = runner.notify
    stopWazzupWebhookRunner = runner.stop
  }

  if (process.env['AERA_MOYSKLAD_ARCHIVE_ENABLED'] === 'true')
    machineMoyskladScopeReader = new DrizzleMoyskladReadStore(
      machineDb.db,
      new MoyskladReadCipher(config.production.credentialsKeyBase64),
    )
  maxStore = new DrizzleMaxStore(machineDb.db)
  const machineNotifications = new DrizzleNotificationStore(machineDb.db)
  const machineNotificationCenter = new NotificationCenter(
    machineNotifications,
    config.production.credentialsKeyBase64,
  )
  noticeStore = machineNotifications
  const aiRequests = new DrizzleAiRequestMeter(machineDb.db)
  const aiSpend = new DrizzleAiSpendStore(machineDb.db)
  machineAiRequests = aiRequests
  configureEffectiveEntitlementAiSpend(aiSpend)
  const machineBilling = new DrizzleBillingReader(machineDb.db)
  const machineOnboarding = new DrizzleOnboardingReader(machineDb.db)
  machineIsFrozen = async (workspaceId: string) =>
    (
      await resolveWorkspaceFreeze(workspaceId, {
        billing: machineBilling,
        onboarding: machineOnboarding,
        now: new Date(),
      })
    ).frozen
  machineRequireWriteAccess = async (workspaceId: string) => {
    await requireProductAccess(workspaceId, 'write', {
      billing: machineBilling,
      now: () => new Date(),
    })
  }

  registerAiUsageRoutes(app, {
    auth,
    store: runtime.store,
    aiRequests,
    spend: aiSpend,
    prices: aiUnitPricesFromEnv(process.env),
    operators: operatorUserIdsFromEnv(process.env),
  })
  stopAiQuotaNotifications = startAiQuotaNotificationScheduler({
    tenantStore: runtime.store,
    center: machineNotificationCenter,
    meter: aiRequests,
    isFrozen: machineIsFrozen,
  })
  if (config.telegram) configureTelegramExtraAlerts(aiQuotaTelegramAlerts(aiRequests))

  const channelBaseUrl = new URL(config.production.email?.verifyUrl ?? 'https://aera-platform.ru/')
    .origin
  const noticeAdapters = []
  if (maxConfig) {
    const maxClient = new MaxClient(maxConfig)
    noticeAdapters.push(
      maxNoticeChannel({
        accounts: maxStore,
        sendText: (chatId, text) => maxClient.sendText(chatId, text),
        baseUrl: channelBaseUrl,
      }),
    )
  }
  if (config.telegram && machineDb.db) {
    const telegramAccounts = new DrizzleTelegramStore(machineDb.db)
    noticeAdapters.push(
      telegramTrialNoticeChannel({
        accounts: telegramAccounts,
        send: telegramReportSender(config.telegram.botToken),
        baseUrl: channelBaseUrl,
      }),
    )
  }
  // Verified account email notices work with BOTH configured AERA providers: SMTP and Resend.
  // The user-controlled channelEmail preference remains disabled by default.
  if (config.production.email) {
    const users = new DrizzleAuthStore(machineDb.db)
    const mail = createSalesMail(config.production.email)
    noticeAdapters.push(
      emailNoticeChannel({
        users,
        send: emailSend(mail, config.production.email.from),
        baseUrl: channelBaseUrl,
      }),
    )
  }
  stopNoticeChannels = startNoticeChannelRuntime({
    db: machineDb.db,
    store: machineNotifications,
    tenants: runtime.store,
    adapters: noticeAdapters,
    webPush: machineNotificationCenter,
  }).stop

  const callStore = new CallAnalysisStore(machineDb.db)
  configureCallAnalysisReportStats((workspaceId, from, to) =>
    callStore.stats(workspaceId, from, to),
  )
  const cloudKey = process.env['CLOUDRU_API_KEY']?.trim()
  registerCallAnalysisRoutes(app, {
    auth,
    tenants: runtime.store,
    store: callStore,
    enabled: Boolean(cloudKey),
  })
  registerMangoCallAnalysisRoutes(app, {
    auth,
    runtime,
    db: machineDb.db,
    callAnalysis: callStore,
    live: ctx.liveCalls,
    ...(inboxPublicBaseUrl ? { publicBaseUrl: inboxPublicBaseUrl } : {}),
  })
  registerZadarmaRoutes(app, {
    auth,
    runtime,
    live: ctx.liveCalls,
    ...(inboxPublicBaseUrl ? { publicBaseUrl: inboxPublicBaseUrl } : {}),
  })
  const callScheduler = startCallAnalysisScheduler({
    store: callStore,
    ...(cloudKey ? { ai: new CloudRuCallAi(cloudKey) } : {}),
    quota: aiRequests,
    spend: aiSpend,
    checklistFor: async (workspaceId) =>
      (await loadCallScript(await runtime.store.forWorkspace(workspaceId)))?.items ?? null,
    download: async (url) => {
      const mango = parseMangoRecordingRef(url.toString())
      if (!mango) {
        return safeGetBytes({ url, policy: config.production.restEgress, timeoutMs: 120_000 })
      }
      const repo = await runtime.store.forWorkspace(mango.workspaceId)
      const connection = await repo.getConnection(mango.connectionId)
      if (
        !connection ||
        connection.providerKey !== MANGO_OFFICE_PROVIDER_KEY ||
        connection.health.status === 'disconnected'
      ) {
        throw new Error('MANGO_CONNECTION_INVALID')
      }
      const credentials = mangoCredentials(
        await runtime.vault.get(repo, {
          workspaceId: mango.workspaceId,
          connectionId: mango.connectionId,
        }),
      )
      const recording = await downloadMangoRecording(credentials, mango.recordingId)
      return {
        status: 200,
        contentType: recording.contentType,
        bytes: recording.bytes,
        url: recording.url,
      }
    },
  })
  stopCallAnalysis = callScheduler.stop
  // Follow-ups after analysed calls and meetings, and call advice to Telegram / MAX.
  {
    const followupMax = maxConfig ? new MaxClient(maxConfig) : null
    const followupTelegram =
      config.telegram && machineDb.db ? new DrizzleTelegramStore(machineDb.db) : null
    const botToken = config.telegram?.botToken
    const stopFollowups = startFollowupScheduler({
      tenants: runtime.store,
      recentCalls: (since) => callStore.recentAnalysed(since),
      calendar: new DrizzleCalendarStore(machineDb.db),
      isFrozen: machineIsFrozen,
      cabinetUrl: channelBaseUrl,
      channels: {
        ...(followupTelegram && botToken
          ? {
              telegram: async (userId, text, link) => {
                if (!(await auth.isUserActive(userId))) return 'skipped'
                const account = await followupTelegram.getAccountByUserId(userId)
                if (!account || !account.notificationsEnabled) return 'skipped'
                return (await sendTelegramWithLink(botToken, account.telegramUserId, text, link))
                  ? 'sent'
                  : 'failed'
              },
            }
          : {}),
        ...(followupMax
          ? {
              max: async (userId, text) => {
                if (!(await auth.isUserActive(userId))) return 'skipped'
                const account = await maxStore.getAccountByUserId(userId)
                if (!account || account.stoppedAt || !account.notificationsEnabled) return 'skipped'
                const result = await followupMax.sendText(account.chatId, text)
                return result.kind === 'accepted' ? 'sent' : 'failed'
              },
            }
          : {}),
      },
    })
    const previousStop = stopCallAnalysis
    stopCallAnalysis = async () => {
      stopFollowups()
      await previousStop()
    }
  }

  const email = config.production.email
  passwordResetMailer =
    email?.provider === 'resend'
      ? new ResendPasswordResetMailer({
          apiKey: email.apiKey,
          from: email.from,
          baseUrl: email.verifyUrl,
        })
      : email?.provider === 'smtp'
        ? new SmtpPasswordResetMailer({
            host: email.host,
            port: email.port,
            username: email.username,
            password: email.password,
            from: email.from,
            baseUrl: email.verifyUrl,
          })
        : undefined
} else {
  const ctx = await bootstrapDemoApi({
    ...(config.buildSha ? { buildSha: config.buildSha } : {}),
    corsOrigins: config.corsOrigins,
    restEgress: config.restEgress,
    ...(config.credentialsKeyBase64 ? { credentialsKeyBase64: config.credentialsKeyBase64 } : {}),
    ...(config.telegram ? { telegram: config.telegram } : {}),
    ...(config.oauth ? { oauth: config.oauth } : {}),
  })
  app = ctx.app
  auth = ctx.auth
  runtime = ctx.runtime
  machineKeys = new WorkspaceApiKeyService(new MemoryWorkspaceApiKeyStore())
  mcpPii = new MemoryMcpPiiSettingsStore()
  mcpOAuthStore = new MemoryMcpOAuthStore()
  maxStore = new MemoryMaxStore()
  passwordResetMailer = new ConsolePasswordResetMailer('http://localhost:3000')
}

registerApiKeyRoutes(app, { auth, store: runtime.store, keys: machineKeys })
registerAskAeraVoiceRoutes(app, {
  auth,
  tenants: runtime.store,
  enabled: config.mode === 'production' && process.env['AERA_ASK_VOICE_STT_ENABLED'] === 'true',
  allowedWorkspaceIds: new Set(
    (process.env['AERA_ASK_VOICE_STT_WORKSPACE_IDS'] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  ),
  ...(process.env['CLOUDRU_API_KEY']?.trim()
    ? { apiKey: process.env['CLOUDRU_API_KEY']!.trim() }
    : {}),
})
// The Amma agent needs the public MCP address, which only the OAuth issuer config provides.
if (mcpOAuthConfig)
  registerAmmaAgentRoutes(app, {
    auth,
    store: runtime.store,
    keys: machineKeys,
    mcpUrl: `${mcpOAuthConfig.issuer}${MCP_RESOURCE_PATH}`,
  })
registerMcpPiiRoutes(app, { auth, store: runtime.store, pii: mcpPii })
const mcpOAuth = mcpOAuthConfig
  ? registerMcpOAuthRoutes(app, {
      auth,
      tenants: runtime.store,
      store: mcpOAuthStore,
      config: mcpOAuthConfig,
    })
  : undefined
registerMcpRoutes(app, {
  store: runtime.store,
  keys: machineKeys,
  pii: mcpPii,
  ...(machineMoyskladScopeReader ? { moyskladScopeReader: machineMoyskladScopeReader } : {}),
  ...(mcpOAuth && mcpOAuthConfig
    ? {
        oauth: {
          authenticate: (token: string) => mcpOAuth.authenticate(token),
          resourceMetadataUrl: mcpResourceMetadataUrl(mcpOAuthConfig),
        },
      }
    : {}),
  ...(machineAiRequests ? { aiRequests: machineAiRequests } : {}),
  ...(machineIsFrozen ? { isFrozen: machineIsFrozen } : {}),
  ...(machineRequireWriteAccess ? { requireWriteAccess: machineRequireWriteAccess } : {}),
})
registerMaxRoutes(app, {
  auth,
  tenants: runtime.store,
  store: maxStore,
  ...(maxConfig ? { config: maxConfig } : {}),
  ...(machineIsFrozen ? { isFrozen: machineIsFrozen } : {}),
  ...(machineAiRequests ? { aiRequests: machineAiRequests } : {}),
  ...(askModel ? { askModel } : {}),
})
if (noticeStore) registerNoticeChannelRoutes(app, { auth, store: noticeStore })
registerPasswordResetRoutes(app, {
  auth,
  ...(passwordResetMailer ? { mailer: passwordResetMailer } : {}),
})
registerGoogleAnalyticsBrowserRoutes(app, {
  auth,
  runtime,
  ...(config.oauth ? { oauth: config.oauth } : {}),
  trace: (event) => console.warn('[ga4-oauth]', JSON.stringify(event)),
})

async function retrySetup(
  provider: string,
  label: string,
  task: () => Promise<unknown>,
  attempts = 5,
): Promise<void> {
  let lastError: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await task()
      if (attempt > 1) console.warn(`[${provider}] ${label} setup recovered on attempt ${attempt}`)
      return
    } catch (error) {
      lastError = error
      if (attempt < attempts)
        await new Promise((resolve) => setTimeout(resolve, Math.min(attempt * 1_500, 6_000)))
    }
  }
  throw lastError
}
const wellKnown = mcpOAuthConfig ? mcpOAuthWellKnown(mcpOAuthConfig) : undefined
const versionedApp = app
const fetchHandler = (request: Request) => wellKnown?.(request) ?? versionedApp.fetch(request)
const server = serve({ fetch: fetchHandler, port: config.port, hostname: config.host }, (info) => {
  console.warn(
    `[api] AERA API listening on http://${info.address}:${info.port}/v1 (${config.mode === 'production' ? 'production, no demo session' : 'local demo workspace'})`,
  )
  if (maxConfig)
    void retrySetup('max', 'webhook', () => configureMaxWebhook(maxConfig))
      .then(() => retrySetup('max', 'commands', () => configureMaxCommands(maxConfig)))
      .catch((error: unknown) =>
        console.error(
          '[max] setup failed after retries:',
          error instanceof Error ? error.message : 'UNKNOWN',
        ),
      )
  if (config.telegram) {
    const telegram = config.telegram
    void (async () => {
      try {
        await retrySetup('telegram', 'base', () => configureTelegramBot(telegram))
      } catch (error) {
        console.error(
          '[telegram] base configuration failed after retries:',
          error instanceof Error ? error.message : error,
        )
      }
      try {
        await retrySetup('telegram', 'experience', () => configureTelegramExperience(telegram))
      } catch (error) {
        console.error(
          '[telegram] experience configuration failed after retries:',
          error instanceof Error ? error.message : error,
        )
      }
      if (telegram.updateMode !== 'polling' || !app) return
      const api = app
      stopPolling = startTelegramPolling({
        config: telegram,
        dispatch: async (update, secret) => {
          await api.request('/v1/telegram/webhook', {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-telegram-bot-api-secret-token': secret,
            },
            body: JSON.stringify(update),
          })
        },
      })
    })().catch((error: unknown) =>
      console.error('[telegram] startup failed:', error instanceof Error ? error.message : error),
    )
  }
})
async function shutdown() {
  server.close()
  stopMoyskladVendorActivation?.()
  configureTelegramExtraAlerts(undefined)
  configureEffectiveEntitlementAiSpend(undefined)
  stopAiQuotaNotifications?.()
  if (stopPolling) await stopPolling()
  if (stopCallAnalysis) await stopCallAnalysis()
  if (stopNoticeChannels) await stopNoticeChannels()
  if (stopWazzupWebhookRunner) await stopWazzupWebhookRunner()
  if (close) await close()
  if (closeMachineDb) await closeMachineDb()
}
process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
