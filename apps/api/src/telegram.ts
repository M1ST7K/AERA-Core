import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  answerChannelQuestion,
  modelTextToTelegramHtml,
  type AskChannelModel,
} from './ask-aera-channel'
import { normalizeEmail, type AuthService } from '@aera/auth'
import { RateLimiter } from './rate-limit'
import type { TelegramAccount, TelegramLanguage, TelegramStore } from '@aera/db'
import {
  DATA_ALERT_INTERVAL_MINUTES,
  dataAlertInterval,
  dataAlertIntervalLabel,
  isDataAlertIntervalMinutes,
} from './data-alert-frequency'
import { workspaceRoleHasPermission, type AiRequestMeter, type WorkspaceRole } from '@aera/domain'
import { enqueueSyncJob, type TenantStore, type WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, resolveUserKpis } from '@aera/semantic-layer'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import {
  applyCompanySetup,
  isSetupRequest,
  planCompanySetup,
  SETUP_APPLY_CALLBACK,
  SETUP_CANCEL_CALLBACK,
  setupAppliedText,
  setupPlanText,
} from './bot-setup'
import { CALL_TASK_CALLBACK } from './call-followup'
import { connectionDto, latestJobs } from './present'
import type { ApiApp } from './app'
import { bearer } from './http'
import { isChangesButton, isSummaryButton, persistentMenu } from './telegram-experience'
import { telegramMiniAppHtml, telegramWebAppSdk } from './telegram-miniapp'
import { investigateRevenue, investigationText } from './revenue-investigation'
import {
  answerChanges,
  answerMetric,
  composeInsightList,
  composeSources,
  composeSummary,
  connectionStatusLabel,
  dataState,
  escapeHtml,
  interpretQuestion,
  isBusinessSignal,
  isLang,
  languageFromCode,
  periodLabel,
  presentInsight,
  presentMetric,
  adKpis,
  questionHelp,
  aiLimitReached,
  workspaceFrozen,
  topInsights,
  windowFor,
  type Lang,
} from './telegram-text'

export type TelegramRuntimeConfig = {
  botToken: string
  /** `webhook` (default) or `polling` for hosts Telegram cannot reach. */
  updateMode?: 'webhook' | 'polling'
  publicBaseUrl: string
  /**
   * Website origin whose cabinet the Mini App opens, so Telegram shows the same cabinet as the
   * site. Unset keeps the built-in Mini App page.
   */
  cabinetUrl?: string
  webhookSecret: string
  adminBootstrapCode?: string
  adminUserIds: readonly string[]
}

type TgUser = {
  id: number
  first_name: string
  last_name?: string
  username?: string
  language_code?: string
}

type TgMessage = {
  message_id: number
  chat: { id: number; type: string }
  from?: TgUser
  text?: string
  /** A shared contact. Telegram sets `user_id` when the card is a Telegram account. */
  contact?: { phone_number: string; user_id?: number }
}

type TgCallback = {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}

type TgUpdate = { update_id: number; message?: TgMessage; callback_query?: TgCallback }

type InlineKeyboard = {
  inline_keyboard: Array<Array<{ text: string; callback_data?: string; web_app?: { url: string } }>>
}

/** One button that shares the sender's own Telegram-verified phone. */
type ContactKeyboard = {
  keyboard: Array<Array<{ text: string; request_contact: true }>>
  resize_keyboard: true
  one_time_keyboard: true
}

type ReplyMarkup = InlineKeyboard | ReturnType<typeof persistentMenu> | ContactKeyboard

/** Chat texts of the main handler. Business numbers and their wording live in telegram-text.ts. */
const BOT_TEXT = {
  ru: {
    open: 'Открыть AERA',
    signInFirst: 'Сначала откройте AERA и войдите в аккаунт.',
    phonePrompt:
      'Чтобы после пробного периода перейти на бесплатный тариф Free, подтвердите свой телефон: нажмите кнопку ниже — Telegram передаст ваш номер. Один Free на один телефон.',
    phoneButton: 'Подтвердить мой телефон',
    phoneVerified: 'Телефон подтверждён. После пробного периода AERA продолжит работу на Free.',
    phoneNotOwn:
      'Это не ваш номер. Нажмите кнопку «Подтвердить мой телефон» — так Telegram передаст номер вашего аккаунта.',
    phoneInvalid: 'Не удалось распознать номер. Попробуйте ещё раз кнопкой ниже.',
    signInToSee:
      'Сначала откройте AERA и войдите в аккаунт — так бот узнает, чьи данные показывать.',
    wrongAdminCode: 'Код администратора неверный.',
    adminTaken: 'Главный администратор уже назначен.',
    adminOn:
      '<b>Режим администратора активирован.</b>\nТеперь вам доступна административная панель.',
    adminOnly: 'Эта команда доступна только администратору AERA.',
    adminStats: (workspaces: number, accounts: number, tickets: number) =>
      `<b>Администрирование AERA</b>\n\nКомпаний: ${workspaces}\nTelegram-клиентов: ${accounts}\nОткрытых обращений: ${tickets}`,
    openAdmin: 'Открыть админку',
    replyFormat: 'Формат: /reply TICKET_ID текст ответа',
    ticketMissing: 'Обращение не найдено или уже закрыто.',
    replySent: 'Ответ отправлен клиенту.',
    supportReplied: 'Поддержка AERA ответила',
    broadcastFormat: 'Формат: /broadcast текст сообщения',
    broadcastDone: (sent: number, total: number) => `Рассылка завершена: ${sent}/${total}.`,
    startLinked: (name: string) =>
      `<b>${name}, здравствуйте.</b>\n\nСводка, изменения и подключения — в AERA. Вопрос можно задать обычным сообщением.`,
    startUnlinked: (name: string) =>
      `<b>${name}, здравствуйте.</b>\n\nОткройте AERA и один раз войдите в аккаунт. Пароль в Telegram не сохраняется.`,
    support: 'Опишите вопрос — ответим здесь же, в Telegram.',
    writeSupport: 'Написать в поддержку',
    openOrAsk: 'Откройте AERA или задайте вопрос обычным сообщением.',
    defaultSubject: 'Вопрос по AERA',
    newTicket: 'Новый запрос в поддержку',
    languagePrompt: '<b>Язык</b>\n\nВыберите язык бота и приложения.',
    alertFrequencyPrompt:
      '<b>Проблемы с данными</b>\n\nКак часто напоминать, пока проблема не исправлена?',
    alertFrequencySet: (value: string) => `Частота предупреждений сохранена: ${value}.`,
    alertFrequencyNoLink:
      'Сначала привяжите Telegram к аккаунту AERA, чтобы настроить уведомления.',
    languageSet: 'Готово: бот и приложение теперь на русском.',
    languageNeedsLink:
      'Сначала откройте AERA и войдите в аккаунт — тогда выбор языка сохранится. Пока бот говорит на языке вашего Telegram.',
  },
  en: {
    open: 'Open AERA',
    signInFirst: 'First open AERA and sign in.',
    phonePrompt:
      'To continue on the free Free plan after the trial, confirm your phone: tap the button below and Telegram shares your number. One Free per phone.',
    phoneButton: 'Confirm my phone',
    phoneVerified: 'Phone confirmed. After the trial AERA continues on Free.',
    phoneNotOwn:
      'That is not your number. Tap «Confirm my phone» so Telegram shares the number of your own account.',
    phoneInvalid: 'Could not read the number. Try again with the button below.',
    signInToSee: 'First open AERA and sign in — this is how the bot knows whose data to show.',
    wrongAdminCode: 'The admin code is wrong.',
    adminTaken: 'The main admin is already set.',
    adminOn: '<b>Admin mode is on.</b>\nYou now have access to the admin panel.',
    adminOnly: 'This command is only for AERA admins.',
    adminStats: (workspaces: number, accounts: number, tickets: number) =>
      `<b>AERA admin</b>\n\nCompanies: ${workspaces}\nTelegram users: ${accounts}\nOpen requests: ${tickets}`,
    openAdmin: 'Open admin panel',
    replyFormat: 'Format: /reply TICKET_ID reply text',
    ticketMissing: 'Request not found or already closed.',
    replySent: 'Reply sent to the customer.',
    supportReplied: 'AERA support replied',
    broadcastFormat: 'Format: /broadcast message text',
    broadcastDone: (sent: number, total: number) => `Broadcast finished: ${sent}/${total}.`,
    startLinked: (name: string) =>
      `<b>Hello, ${name}.</b>\n\nSummary, changes and connections are in AERA. You can ask a question in a plain message.`,
    startUnlinked: (name: string) =>
      `<b>Hello, ${name}.</b>\n\nOpen AERA and sign in once. Your password is not stored in Telegram.`,
    support: 'Describe your question — we will reply right here, in Telegram.',
    writeSupport: 'Message support',
    openOrAsk: 'Open AERA or ask a question in a plain message.',
    defaultSubject: 'Question about AERA',
    newTicket: 'New support request',
    languagePrompt: '<b>Language</b>\n\nChoose the language of the bot and the app.',
    alertFrequencyPrompt:
      '<b>Data problems</b>\n\nHow often should I remind you until the issue is resolved?',
    alertFrequencySet: (value: string) => `Alert frequency saved: ${value}.`,
    alertFrequencyNoLink: 'Link your Telegram account to AERA first to manage notifications.',
    languageSet: 'Done: the bot and the app are now in English.',
    languageNeedsLink:
      'First open AERA and sign in — then your language choice will be saved. Until then the bot uses your Telegram language.',
  },
} satisfies Record<Lang, Record<string, unknown>>

function alertFrequencyKeyboard(current: number | undefined, lang: Lang): InlineKeyboard {
  const selected = dataAlertInterval(current)
  const buttons = DATA_ALERT_INTERVAL_MINUTES.map((minutes) => ({
    text: `${minutes === selected ? '✓ ' : ''}${dataAlertIntervalLabel(minutes, lang)}`,
    callback_data: `data-alert:${minutes}`,
  }))
  return {
    inline_keyboard: [
      buttons.slice(0, 2),
      buttons.slice(2, 4),
      buttons.slice(4, 6),
      buttons.slice(6, 7),
    ],
  }
}

/** «Русский» / «English» buttons; the current language is ticked. */
function languageKeyboard(current: Lang): InlineKeyboard {
  const mark = (lang: Lang, label: string) => `${lang === current ? '✓ ' : ''}${label}`
  return {
    inline_keyboard: [
      [
        { text: mark('ru', 'Русский'), callback_data: 'language:ru' },
        { text: mark('en', 'English'), callback_data: 'language:en' },
      ],
    ],
  }
}

export type ValidatedTelegramInit = {
  user: TgUser
  authDate: number
  queryId: string | null
}

const APP_PATH = '/v1/telegram/app'
const MAX_INIT_AGE_SECONDS = 6 * 60 * 60
/** Launch data traded for a cabinet session must come from a recent app launch. */
const SESSION_INIT_MAX_AGE_SECONDS = 60 * 60

function safeEqualHex(expectedHex: string, actualHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex) || !/^[a-f0-9]{64}$/i.test(actualHex)) return false
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = Buffer.from(actualHex, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function validateTelegramInitData(
  initData: string,
  botToken: string,
  now = new Date(),
): ValidatedTelegramInit {
  if (!initData || initData.length > 8192) throw new Error('TELEGRAM_INIT_INVALID')
  const params = new URLSearchParams(initData)
  // Telegram signs a map of unique fields; duplicate keys must not be allowed
  // to give validation and downstream consumers different interpretations.
  const keys = new Set<string>()
  const pairs: string[] = []
  for (const [key, value] of params.entries()) {
    if (keys.has(key)) throw new Error('TELEGRAM_INIT_INVALID')
    keys.add(key)
    if (key !== 'hash') pairs.push(`${key}=${value}`)
  }
  const hash = params.get('hash')
  if (!hash) throw new Error('TELEGRAM_INIT_INVALID')
  pairs.sort()
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const calculated = createHmac('sha256', secret).update(pairs.join('\n')).digest('hex')
  if (!safeEqualHex(hash, calculated)) throw new Error('TELEGRAM_INIT_INVALID')

  const authDate = Number(params.get('auth_date'))
  if (!Number.isInteger(authDate)) throw new Error('TELEGRAM_INIT_INVALID')
  const age = Math.floor(now.getTime() / 1000) - authDate
  if (age < -60 || age > MAX_INIT_AGE_SECONDS) throw new Error('TELEGRAM_INIT_EXPIRED')
  const rawUser = params.get('user')
  if (!rawUser) throw new Error('TELEGRAM_INIT_INVALID')
  let user: unknown
  try {
    user = JSON.parse(rawUser)
  } catch {
    throw new Error('TELEGRAM_INIT_INVALID')
  }
  if (!user || typeof user !== 'object' || Array.isArray(user))
    throw new Error('TELEGRAM_INIT_INVALID')
  const parsed = user as Partial<TgUser>
  if (
    typeof parsed.id !== 'number' ||
    !Number.isSafeInteger(parsed.id) ||
    parsed.id <= 0 ||
    typeof parsed.first_name !== 'string' ||
    !parsed.first_name.trim()
  )
    throw new Error('TELEGRAM_INIT_INVALID')
  return { user: parsed as TgUser, authDate, queryId: params.get('query_id') }
}

class TelegramBotApi {
  constructor(private readonly token: string) {}

  async call<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
    const body = (await response.json()) as { ok: boolean; result?: T; description?: string }
    if (!response.ok || !body.ok)
      throw new Error(`Telegram ${method}: ${body.description ?? response.status}`)
    return body.result as T
  }

  sendMessage(chatId: string | number, text: string, replyMarkup?: ReplyMarkup) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    })
  }
}

const appUrl = (config: TelegramRuntimeConfig, tab?: string) =>
  `${config.publicBaseUrl}${APP_PATH}${tab ? `?tab=${encodeURIComponent(tab)}` : ''}`

/**
 * One action under a bot message. The reply keyboard already offers the summary and changes;
 * the 'summary', 'insights' and 'sources' callbacks stay supported for older messages.
 */
function mainKeyboard(config: TelegramRuntimeConfig, lang: Lang = 'ru'): InlineKeyboard {
  return { inline_keyboard: [[{ text: BOT_TEXT[lang].open, web_app: { url: appUrl(config) } }]] }
}

/**
 * Bot answers use rolling windows bounded by the history entitlement. Callers label the answer
 * with the returned `days`, which can be shorter than requested.
 */
async function windowAnalysis(repo: WorkspaceRepository, now: Date, requestedDays: number) {
  const workspace = await repo.getWorkspace()
  const window = windowFor(now, requestedDays, workspace.entitlements.historyDays)
  const analysis = await analyzeWorkspace(repo, {
    period: window.period,
    comparison: window.comparison,
    now,
  })
  return { analysis, days: window.days }
}

/** Windows the Mini App offers; the default matches the chat (7 days). */
const APP_WINDOWS = [7, 30, 90] as const

async function dashboardPayload(
  repo: WorkspaceRepository,
  userId: string,
  role: WorkspaceRole,
  now: Date,
  requestedDays: number,
  lang: Lang,
) {
  const workspace = await repo.getWorkspace()
  const history = workspace.entitlements.historyDays
  // Offer only windows the history entitlement covers, so a tapped window is the one analysed.
  const windows = APP_WINDOWS.filter((w) => w <= history)
  const offered = windows.length > 0 ? windows : [Math.max(1, history)]
  const requested = offered.includes(requestedDays) ? requestedDays : offered[0]!
  const { analysis, days: analysed } = await windowAnalysis(repo, now, requested)
  const [records, jobs] = await Promise.all([repo.listRecords(), repo.listSyncJobs()])
  const latest = latestJobs(jobs)
  const currency = analysis.workspace.baseCurrency
  const present = (i: (typeof analysis.insights)[number]) => presentInsight(i, currency, lang)
  // Ranked per kind, so data problems never push business changes out of the list.
  const insights = [
    ...topInsights(analysis.insights.filter(isBusinessSignal), 8).map(present),
    ...topInsights(
      analysis.insights.filter((i) => !isBusinessSignal(i)),
      8,
    ).map(present),
  ]
  const openIssues =
    (analysis.dataQuality.bySeverity.critical ?? 0) + (analysis.dataQuality.bySeverity.high ?? 0)
  return {
    workspace: {
      id: analysis.workspace.id,
      name: analysis.workspace.name,
      role,
      canManageIntegrations: workspaceRoleHasPermission(role, 'integrations.manage'),
      currency: analysis.workspace.baseCurrency,
    },
    period: { days: analysed, requested, label: periodLabel(analysed, lang) },
    windows: offered,
    kpis: [...(await resolveUserKpis(repo, userId, analysis)).keys, ...adKpis(analysis)].map(
      (key) => presentMetric(key, analysis, lang),
    ),
    insights,
    dataState: dataState(analysis.connections, analysis.insights, openIssues, lang),
    connections: analysis.connections
      .filter((item) => item.health.status !== 'disconnected')
      .map((item) => ({
        ...connectionDto(item, records, now, latest.get(item.id)),
        statusLabel: connectionStatusLabel(item.health.status, lang),
      })),
    generatedAt: now.toISOString(),
  }
}

type TelegramRouteOptions = {
  runtime: IntegrationRuntime
  auth: AuthService
  telegramStore: TelegramStore
  config: TelegramRuntimeConfig
  now?: () => Date
  onSyncEnqueued?: (workspaceId: string) => void
  /** Each answered question spends one AI request of the workspace. */
  aiRequests?: AiRequestMeter
  /** The model for answers, as in the cabinet's Ask. */
  askModel?: AskChannelModel
  /** True for a workspace frozen after its trial: the bot shows no business data. */
  isFrozen?: (workspaceId: string) => Promise<boolean>
  /** Stores the owner's Telegram-verified phone for the Free plan (hash only). */
  verifyPhone?: (input: {
    userId: string
    senderTelegramUserId: string
    contactTelegramUserId: string | null
    phone: string
    at: Date
  }) => Promise<'VERIFIED' | 'NOT_OWN_CONTACT' | 'INVALID_PHONE'>
  /** «Задача» under a call-without-CRM alert: creates the AERA call-back task (call-followup). */
  callTask?: (input: {
    repo: WorkspaceRepository
    actorId: string
    role: WorkspaceRole
    key: string
    lang: Lang
  }) => Promise<string>
}

export function registerTelegramRoutes(app: ApiApp, options: TelegramRouteOptions) {
  const now = options.now ?? (() => new Date())
  const bot = new TelegramBotApi(options.config.botToken)
  const tenantStore: TenantStore = options.runtime.store
  const configuredAdmins = new Set(options.config.adminUserIds)
  const isFrozen = async (workspaceId: string) => (await options.isFrozen?.(workspaceId)) ?? false
  const linkByTelegram = new RateLimiter(now, 10, 15 * 60_000)
  const linkByEmail = new RateLimiter(now, 10, 15 * 60_000)
  const seenUpdates = new Set<number>()
  const markUpdateSeen = (updateId: number): boolean => {
    if (seenUpdates.has(updateId)) return true
    if (seenUpdates.size >= 5_000) {
      const oldest = seenUpdates.values().next().value
      if (oldest !== undefined) seenUpdates.delete(oldest)
    }
    seenUpdates.add(updateId)
    return false
  }

  const initFromHeader = (header: string | undefined) => {
    if (!header) throw new Error('TELEGRAM_INIT_MISSING')
    return validateTelegramInitData(header, options.config.botToken, now())
  }

  const activeMembershipsForUser = async (userId: string) => {
    const memberships = (await tenantStore.listMemberships(userId)).filter(
      (membership) => membership.status === 'active',
    )
    const checked = await Promise.all(
      memberships.map(async (membership) => ({
        membership,
        workspace: await (await tenantStore.forWorkspace(membership.workspaceId)).getWorkspace(),
      })),
    )
    return checked
      .filter(({ workspace }) => (workspace.status ?? 'active') === 'active')
      .map(({ membership }) => membership)
  }

  const resolveAccount = async (telegramUserId: string) => {
    const account = await options.telegramStore.getAccount(telegramUserId)
    if (!account) return undefined
    const user = await options.auth.store.getUser(account.userId)
    // Revoking an AERA account revokes Telegram data access, not just
    // credential minting at /telegram/api/session.
    if (!user || user.disabledAt || !user.emailVerifiedAt) return undefined
    const memberships = await activeMembershipsForUser(account.userId)
    let membership = memberships.find((item) => item.workspaceId === account.workspaceId)
    if (!membership && memberships[0]) {
      membership = memberships[0]
      await options.telegramStore.setWorkspace(
        telegramUserId,
        membership.workspaceId,
        now().toISOString(),
      )
    }
    if (!membership) return undefined
    return { account: { ...account, workspaceId: membership.workspaceId }, membership, memberships }
  }

  // Platform authority is revocable only by changing the trusted deployment allowlist.
  // Historical DB isPlatformAdmin flags and leaked /claim codes never authorize access.
  const isAdmin = (telegramUserId: string, account?: TelegramAccount) =>
    Boolean(account && configuredAdmins.has(telegramUserId))

  const requireTelegramAccount = async (header: string | undefined) => {
    const init = initFromHeader(header)
    const resolved = await resolveAccount(String(init.user.id))
    if (!resolved) throw new Error('TELEGRAM_NOT_LINKED')
    await options.telegramStore.upsertAccount({
      ...resolved.account,
      username: init.user.username ?? null,
      firstName: init.user.first_name,
      lastName: init.user.last_name ?? null,
      lastSeenAt: now().toISOString(),
    })
    return { init, ...resolved, admin: isAdmin(String(init.user.id), resolved.account) }
  }

  const linkAccount = async (init: ValidatedTelegramInit, userId: string, workspaceId: string) => {
    // A re-link keeps the language the user chose; a first link follows Telegram's language.
    const previous = await options.telegramStore.getAccount(String(init.user.id))
    const linked = await options.telegramStore.linkAccountOnce({
      telegramUserId: String(init.user.id),
      workspaceId,
      userId,
      username: init.user.username ?? null,
      firstName: init.user.first_name,
      lastName: init.user.last_name ?? null,
      notificationsEnabled: true,
      digestEnabled: true,
      criticalAlertsEnabled: true,
      dataAlertIntervalMinutes: previous?.dataAlertIntervalMinutes ?? 10,
      language: previous?.language ?? languageFromCode(init.user.language_code),
      // Legacy persistence field only: never cache platform authority in the user row.
      isPlatformAdmin: false,
      lastSeenAt: now().toISOString(),
    })
    if (linked === 'conflict') throw new Error('TELEGRAM_ACCOUNT_ALREADY_LINKED')
    return linked
  }

  /** Support-ticket PII is delivered only to currently linked, active AERA admins. */
  const sendAdminAlert = async (text: (lang: Lang) => string) => {
    const recipients = await Promise.all(
      [...configuredAdmins].map(async (id) => {
        try {
          // A configured Telegram ID alone is not enough: the same identity and
          // active workspace membership gate protects the privileged admin API.
          const linked = await resolveAccount(id)
          return linked ? { id, language: linked.account.language } : null
        } catch {
          return null // Identity lookup failure must not cause a privileged delivery.
        }
      }),
    )
    await Promise.allSettled(
      recipients
        .filter((row): row is { id: string; language: Lang } => row !== null)
        .map(({ id, language }) => bot.sendMessage(id, text(language))),
    )
  }

  const languageOf = async (telegramUserId: string): Promise<Lang> =>
    (await options.telegramStore.getAccount(telegramUserId))?.language ?? 'ru'

  app.get('/telegram/sdk.js', (c) =>
    c.body(telegramWebAppSdk(), 200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=86400',
      'x-content-type-options': 'nosniff',
    }),
  )

  app.get('/telegram/app', (c) =>
    c.html(telegramMiniAppHtml(options.config.cabinetUrl), 200, {
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'self'",
    }),
  )

  app.get('/telegram/api/state', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      const tgId = String(init.user.id)
      const resolved = await resolveAccount(tgId)
      if (!resolved)
        return c.json({
          linked: false,
          language: languageFromCode(init.user.language_code),
          telegram: { firstName: init.user.first_name },
          admin: configuredAdmins.has(tgId),
        })
      const lang = resolved.account.language
      const user = await options.auth.store.getUser(resolved.account.userId)
      const workspaces = await Promise.all(
        resolved.memberships.map(async (membership) => ({
          ...(await (await tenantStore.forWorkspace(membership.workspaceId)).getWorkspace()),
          role: membership.role,
        })),
      )
      const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
      return c.json({
        linked: true,
        language: lang,
        telegram: { firstName: init.user.first_name, username: init.user.username ?? null },
        user: {
          displayName: user?.displayName ?? init.user.first_name,
          email: user?.email ?? null,
        },
        workspaces: workspaces.map((item) => ({ id: item.id, name: item.name, role: item.role })),
        preferences: {
          notificationsEnabled: resolved.account.notificationsEnabled,
          digestEnabled: resolved.account.digestEnabled,
          criticalAlertsEnabled: resolved.account.criticalAlertsEnabled,
          dataAlertIntervalMinutes: dataAlertInterval(resolved.account.dataAlertIntervalMinutes),
          language: lang,
        },
        admin: isAdmin(tgId, resolved.account),
        frozen: await isFrozen(repo.workspaceId),
        dashboard: (await isFrozen(repo.workspaceId))
          ? null
          : await dashboardPayload(
              repo,
              resolved.account.userId,
              resolved.membership.role,
              now(),
              Number(c.req.query('days') ?? 7),
              lang,
            ),
        tickets: await options.telegramStore.listUserTickets(tgId),
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/link', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as {
        email?: string
        password?: string
        code?: string
        workspaceId?: string
      }
      if (!body.email || !body.password) return c.json({ error: 'VALIDATION_FAILED' }, 400)
      if (
        !linkByTelegram.allow(`tg:${init.user.id}`) ||
        !linkByEmail.allow(`email:${normalizeEmail(body.email)}`)
      )
        return c.json({ error: 'RATE_LIMITED' }, 429)
      const code = typeof body.code === 'string' ? body.code.slice(0, 32) : undefined
      const { user, session } = await options.auth.login(
        { email: body.email, password: body.password, ...(code ? { code } : {}) },
        `telegram-link:${init.user.id}`,
      )
      try {
        const memberships = await activeMembershipsForUser(user.id)
        const membership = body.workspaceId
          ? memberships.find((item) => item.workspaceId === body.workspaceId)
          : memberships[0]
        if (!membership) return c.json({ error: 'WORKSPACE_NOT_FOUND' }, 404)
        await linkAccount(init, user.id, membership.workspaceId)
        return c.json({ ok: true })
      } finally {
        await options.auth.logout({
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
        })
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'TELEGRAM_ACCOUNT_ALREADY_LINKED')
        return c.json({ error: 'TELEGRAM_ACCOUNT_ALREADY_LINKED' }, 409)
      return c.json({ error: 'LINK_FAILED' }, 401)
    }
  })

  /**
   * The cabinet opened inside Telegram trades the signed launch data of an already linked
   * account for a regular session, so a linked user is not asked for the password again. The
   * account was linked with the password (and second factor), and the launch data must be fresh.
   */
  app.post('/telegram/api/session', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      if (now().getTime() / 1000 - init.authDate > SESSION_INIT_MAX_AGE_SECONDS)
        return c.json({ error: 'TELEGRAM_INIT_EXPIRED' }, 401)
      const resolved = await resolveAccount(String(init.user.id))
      if (!resolved) return c.json({ error: 'TELEGRAM_NOT_LINKED' }, 404)
      const user = await options.auth.store.getUser(resolved.account.userId)
      if (!user) return c.json({ error: 'TELEGRAM_NOT_LINKED' }, 404)
      const session = await options.auth.issueSession(user.id, 'telegram-cabinet')
      return c.json({
        accessToken: session.accessToken,
        accessExpiresAt: session.accessExpiresAt,
        refreshToken: session.refreshToken,
        refreshExpiresAt: session.refreshExpiresAt,
        user: { id: user.id, email: user.email, displayName: user.displayName },
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  /**
   * A user signed in to the cabinet inside Telegram links this Telegram account, so the bot
   * sends them summaries. An account already linked to the same user is left as it is.
   */
  app.post('/telegram/api/link-session', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      const { userId } = await options.auth.resolveAccess(bearer(c.req.header('authorization')))
      const current = await options.telegramStore.getAccount(String(init.user.id))
      if (current?.userId === userId) return c.json({ ok: true, linked: 'existing' })
      const membership = (await activeMembershipsForUser(userId))[0]
      if (!membership) return c.json({ error: 'WORKSPACE_NOT_FOUND' }, 404)
      const linked = await linkAccount(init, userId, membership.workspaceId)
      return c.json({ ok: true, linked })
    } catch (error) {
      if (error instanceof Error && error.message === 'TELEGRAM_ACCOUNT_ALREADY_LINKED')
        return c.json({ error: 'TELEGRAM_ACCOUNT_ALREADY_LINKED' }, 409)
      return c.json({ error: 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/workspace', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as { workspaceId?: string }
      const membership = ctx.memberships.find((item) => item.workspaceId === body.workspaceId)
      if (!membership) return c.json({ error: 'WORKSPACE_NOT_FOUND' }, 404)
      await options.telegramStore.setWorkspace(
        String(ctx.init.user.id),
        membership.workspaceId,
        now().toISOString(),
      )
      return c.json({ ok: true })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.patch('/telegram/api/preferences', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as Record<string, unknown>
      const patch: {
        notificationsEnabled?: boolean
        digestEnabled?: boolean
        criticalAlertsEnabled?: boolean
        dataAlertIntervalMinutes?: number
        language?: TelegramLanguage
      } = {}
      for (const key of ['notificationsEnabled', 'digestEnabled', 'criticalAlertsEnabled'] as const)
        if (typeof body[key] === 'boolean') patch[key] = body[key] as boolean
      if (body['dataAlertIntervalMinutes'] !== undefined) {
        if (!isDataAlertIntervalMinutes(body['dataAlertIntervalMinutes']))
          return c.json({ error: 'VALIDATION_FAILED' }, 400)
        patch.dataAlertIntervalMinutes = body['dataAlertIntervalMinutes']
      }
      if (body['language'] !== undefined) {
        if (!isLang(body['language'])) return c.json({ error: 'VALIDATION_FAILED' }, 400)
        patch.language = body['language']
      }
      const tgId = String(ctx.init.user.id)
      await options.telegramStore.setPreferences(tgId, patch, now().toISOString())
      // The reply keyboard under the chat is re-sent in the new language.
      if (patch.language && patch.language !== ctx.account.language)
        await bot
          .sendMessage(
            tgId,
            BOT_TEXT[patch.language].languageSet,
            persistentMenu(options.config, patch.language),
          )
          .catch(() => undefined)
      return c.json({ ok: true })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/sync/:connectionId', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!workspaceRoleHasPermission(ctx.membership.role, 'integrations.manage'))
        return c.json({ error: 'FORBIDDEN' }, 403)
      const repo = await tenantStore.forWorkspace(ctx.membership.workspaceId)
      if (await isFrozen(repo.workspaceId)) return c.json({ error: 'PRODUCT_ACCESS_BLOCKED' }, 403)
      const connection = await repo.getConnection(c.req.param('connectionId'))
      if (!connection || connection.health.status === 'disconnected')
        return c.json({ error: 'NOT_FOUND' }, 404)
      const at = now().toISOString()
      const { job, created } = await enqueueSyncJob(repo, {
        id: `telegram_${crypto.randomUUID()}`,
        connectionId: connection.id,
        kind: 'incremental',
        at,
      })
      if (created) options.onSyncEnqueued?.(repo.workspaceId)
      return c.json({ ok: true, jobId: job.id, state: job.state })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/support', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as { subject?: string; message?: string }
      const subject =
        body.subject?.trim().slice(0, 120) || BOT_TEXT[ctx.account.language].defaultSubject
      const message = body.message?.trim().slice(0, 4000)
      if (!message) return c.json({ error: 'MESSAGE_REQUIRED' }, 400)
      const ticket = await options.telegramStore.createTicket({
        workspaceId: ctx.membership.workspaceId,
        telegramUserId: String(ctx.init.user.id),
        userId: ctx.account.userId,
        subject,
        message,
        at: now().toISOString(),
      })
      await sendAdminAlert(
        (lang) =>
          `<b>${BOT_TEXT[lang].newTicket}</b>\n${escapeHtml(subject)}\n\n${escapeHtml(message)}\n\n<code>${ticket.id}</code>`,
      )
      return c.json({ ok: true, ticket })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.delete('/telegram/api/link', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      await options.telegramStore.unlink(String(init.user.id))
      return c.body(null, 204)
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.get('/telegram/api/admin', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!ctx.admin) return c.json({ error: 'FORBIDDEN' }, 403)
      const workspaceIds = await tenantStore.listWorkspaceIds()
      const workspaces = await Promise.all(
        workspaceIds.map(async (id) => {
          const repo = await tenantStore.forWorkspace(id)
          const [workspace, connections, issues] = await Promise.all([
            repo.getWorkspace(),
            repo.listConnections(),
            repo.listDataQualityIssues(),
          ])
          return {
            id,
            name: workspace.name,
            connections: connections.filter((x) => x.health.status !== 'disconnected').length,
            degraded: connections.filter((x) =>
              ['degraded', 'action_required', 'rate_limited'].includes(x.health.status),
            ).length,
            qualityIssues: issues.length,
          }
        }),
      )
      const accounts = await options.telegramStore.listAccounts()
      return c.json({
        stats: {
          workspaces: workspaces.length,
          linkedTelegramUsers: accounts.length,
          openTickets: (await options.telegramStore.listOpenTickets()).length,
          degradedConnections: workspaces.reduce((sum, x) => sum + x.degraded, 0),
        },
        workspaces,
        tickets: await options.telegramStore.listOpenTickets(30),
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/admin/broadcast', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!ctx.admin) return c.json({ error: 'FORBIDDEN' }, 403)
      const body = (await c.req.json()) as { message?: string }
      const message = body.message?.trim().slice(0, 3500)
      if (!message) return c.json({ error: 'MESSAGE_REQUIRED' }, 400)
      const accounts = (await options.telegramStore.listAccounts()).filter(
        (x) => x.notificationsEnabled,
      )
      const results = await Promise.allSettled(
        accounts.map((item) =>
          bot.sendMessage(
            item.telegramUserId,
            `<b>AERA</b>\n\n${escapeHtml(message)}`,
            mainKeyboard(options.config, item.language),
          ),
        ),
      )
      return c.json({
        ok: true,
        sent: results.filter((x) => x.status === 'fulfilled').length,
        total: accounts.length,
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/admin/tickets/:ticketId/reply', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!ctx.admin) return c.json({ error: 'FORBIDDEN' }, 403)
      const body = (await c.req.json()) as { message?: string }
      const message = body.message?.trim().slice(0, 3500)
      if (!message) return c.json({ error: 'MESSAGE_REQUIRED' }, 400)
      const ticket = await options.telegramStore.resolveTicket(
        c.req.param('ticketId'),
        message,
        now().toISOString(),
      )
      if (!ticket) return c.json({ error: 'NOT_FOUND' }, 404)
      const customerLang = await languageOf(ticket.telegramUserId)
      await bot.sendMessage(
        ticket.telegramUserId,
        `<b>${BOT_TEXT[customerLang].supportReplied}</b>\n\n${escapeHtml(message)}`,
        mainKeyboard(options.config, customerLang),
      )
      return c.json({ ok: true })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/webhook', async (c) => {
    const secret = c.req.header('x-telegram-bot-api-secret-token') ?? ''
    const expected = options.config.webhookSecret
    if (
      secret.length !== expected.length ||
      !timingSafeEqual(Buffer.from(secret), Buffer.from(expected))
    )
      return c.json({ ok: false }, 401)
    const update = (await c.req.json()) as TgUpdate
    if (typeof update.update_id === 'number' && markUpdateSeen(update.update_id))
      return c.json({ ok: true })
    try {
      if (update.callback_query) {
        const query = update.callback_query
        await bot.call('answerCallbackQuery', { callback_query_id: query.id })
        const tgId = String(query.from.id)
        const resolved = await resolveAccount(tgId)
        // Inline keyboards can be copied into group chats. Never send tenant
        // summaries, source health or callback-task results to a group.
        if (
          !query.message ||
          query.message.chat.type !== 'private' ||
          query.message.chat.id !== query.from.id
        )
          return c.json({ ok: true })
        const lang = resolved?.account.language ?? languageFromCode(query.from.language_code)
        const chosen = query.data?.startsWith('language:') ? query.data.slice(9) : null
        if (chosen !== null) {
          if (!isLang(chosen)) return c.json({ ok: true })
          if (!resolved) {
            await bot.sendMessage(
              query.message.chat.id,
              BOT_TEXT[chosen].languageNeedsLink,
              mainKeyboard(options.config, chosen),
            )
            return c.json({ ok: true })
          }
          await options.telegramStore.setPreferences(
            tgId,
            { language: chosen },
            now().toISOString(),
          )
          await bot.sendMessage(
            query.message.chat.id,
            BOT_TEXT[chosen].languageSet,
            persistentMenu(options.config, chosen),
          )
          return c.json({ ok: true })
        }
        if (!resolved) {
          await bot.sendMessage(
            query.message.chat.id,
            BOT_TEXT[lang].signInFirst,
            mainKeyboard(options.config, lang),
          )
          return c.json({ ok: true })
        }
        if (query.data?.startsWith('data-alert:')) {
          const minutes = Number(query.data.slice('data-alert:'.length))
          if (!isDataAlertIntervalMinutes(minutes)) return c.json({ ok: true })
          await options.telegramStore.setPreferences(
            tgId,
            { dataAlertIntervalMinutes: minutes },
            now().toISOString(),
          )
          await bot.sendMessage(
            query.message.chat.id,
            BOT_TEXT[lang].alertFrequencySet(dataAlertIntervalLabel(minutes, lang)),
            alertFrequencyKeyboard(minutes, lang),
          )
          return c.json({ ok: true })
        }
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        const taskKey = query.data?.startsWith(CALL_TASK_CALLBACK)
          ? query.data.slice(CALL_TASK_CALLBACK.length)
          : null
        if (taskKey !== null) {
          if (!options.callTask || !/^[a-f0-9]{16}$/.test(taskKey)) return c.json({ ok: true })
          const text = (await isFrozen(repo.workspaceId))
            ? workspaceFrozen(lang)
            : await options.callTask({
                repo,
                actorId: resolved.account.userId,
                role: resolved.membership.role,
                key: taskKey,
                lang,
              })
          await bot.sendMessage(query.message.chat.id, text, mainKeyboard(options.config, lang))
          return c.json({ ok: true })
        }
        if (query.data === SETUP_APPLY_CALLBACK || query.data === SETUP_CANCEL_CALLBACK) {
          let text = lang === 'en' ? 'Setup cancelled.' : 'Хорошо, ничего не меняю.'
          if (query.data === SETUP_APPLY_CALLBACK) {
            if (await isFrozen(repo.workspaceId)) text = workspaceFrozen(lang)
            else if (
              !workspaceRoleHasPermission(resolved.membership.role, 'dashboard.layout.manage')
            )
              text =
                lang === 'en'
                  ? 'Your role cannot change the workspace setup. Ask the owner.'
                  : 'Ваша роль не может менять настройку кабинета. Попросите владельца.'
            else {
              const { analysis } = await windowAnalysis(repo, now(), 30)
              const plan = planCompanySetup(analysis)
              await applyCompanySetup(repo, {
                userId: resolved.account.userId,
                plan,
                channel: 'telegram',
                at: now(),
                setPreferences: () =>
                  options.telegramStore.setPreferences(
                    tgId,
                    {
                      notificationsEnabled: true,
                      digestEnabled: true,
                      criticalAlertsEnabled: true,
                    },
                    now().toISOString(),
                  ),
              })
              text = setupAppliedText(plan, lang)
            }
          }
          await bot.sendMessage(query.message.chat.id, text, mainKeyboard(options.config, lang))
          return c.json({ ok: true })
        }
        let reply: string | null = null
        if (
          ['summary', 'insights', 'sources'].includes(query.data ?? '') &&
          (await isFrozen(repo.workspaceId))
        )
          reply = workspaceFrozen(lang)
        else if (query.data === 'summary') {
          const { analysis, days } = await windowAnalysis(repo, now(), 7)
          const kpis = await resolveUserKpis(repo, resolved.account.userId, analysis)
          reply = composeSummary(analysis, days, lang, kpis.keys)
        } else if (query.data === 'insights')
          reply = composeInsightList((await windowAnalysis(repo, now(), 7)).analysis, lang)
        else if (query.data === 'sources')
          reply = composeSources(await repo.listConnections(), lang)
        if (reply)
          await bot.sendMessage(query.message.chat.id, reply, mainKeyboard(options.config, lang))
        return c.json({ ok: true })
      }

      const message = update.message
      if (!message?.from || message.chat.type !== 'private') return c.json({ ok: true })
      const tgId = String(message.from.id)
      const text = message.text?.trim() ?? ''
      const resolved = await resolveAccount(tgId)
      const command = text.split(/\s+/, 1)[0]?.split('@')[0]?.toLowerCase()
      // Until the account is linked, every message follows its own Telegram language.
      const lang = resolved?.account.language ?? languageFromCode(message.from.language_code)
      const t = BOT_TEXT[lang]

      const contactKeyboard = (): ContactKeyboard => ({
        keyboard: [[{ text: t.phoneButton, request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true,
      })
      if (message.contact && options.verifyPhone) {
        if (!resolved) {
          await bot.sendMessage(message.chat.id, t.signInFirst, mainKeyboard(options.config, lang))
          return c.json({ ok: true })
        }
        const result = await options.verifyPhone({
          userId: resolved.account.userId,
          senderTelegramUserId: tgId,
          contactTelegramUserId:
            message.contact.user_id === undefined ? null : String(message.contact.user_id),
          phone: message.contact.phone_number,
          at: now(),
        })
        if (result === 'VERIFIED')
          await bot.sendMessage(
            message.chat.id,
            t.phoneVerified,
            mainKeyboard(options.config, lang),
          )
        else
          await bot.sendMessage(
            message.chat.id,
            result === 'NOT_OWN_CONTACT' ? t.phoneNotOwn : t.phoneInvalid,
            contactKeyboard(),
          )
        return c.json({ ok: true })
      }
      if (
        options.verifyPhone &&
        (command === '/phone' || (command === '/start' && text.split(/\s+/)[1] === 'phone'))
      ) {
        if (!resolved)
          await bot.sendMessage(message.chat.id, t.signInFirst, mainKeyboard(options.config, lang))
        else await bot.sendMessage(message.chat.id, t.phonePrompt, contactKeyboard())
        return c.json({ ok: true })
      }

      if (command === '/claim') {
        // Legacy bootstrap command is display-only for explicitly configured admins.
        // Neither a retained code nor the absence of an old admin link can grant rights.
        if (!isAdmin(tgId, resolved?.account)) await bot.sendMessage(message.chat.id, t.adminOnly)
        else await bot.sendMessage(message.chat.id, t.adminOn, mainKeyboard(options.config, lang))
        return c.json({ ok: true })
      }

      if (command === '/admin') {
        if (!isAdmin(tgId, resolved?.account)) {
          await bot.sendMessage(message.chat.id, t.adminOnly)
        } else {
          const ids = await tenantStore.listWorkspaceIds()
          const accounts = await options.telegramStore.listAccounts()
          const tickets = await options.telegramStore.listOpenTickets()
          await bot.sendMessage(
            message.chat.id,
            t.adminStats(ids.length, accounts.length, tickets.length),
            {
              inline_keyboard: [
                [{ text: t.openAdmin, web_app: { url: appUrl(options.config, 'admin') } }],
              ],
            },
          )
        }
        return c.json({ ok: true })
      }

      if (command === '/reply' && isAdmin(tgId, resolved?.account)) {
        const match = text.match(/^\/reply(?:@\w+)?\s+(tgs_[\w-]+)\s+([\s\S]+)$/i)
        if (!match) await bot.sendMessage(message.chat.id, t.replyFormat)
        else {
          const ticket = await options.telegramStore.resolveTicket(
            match[1]!,
            match[2]!,
            now().toISOString(),
          )
          if (!ticket) await bot.sendMessage(message.chat.id, t.ticketMissing)
          else {
            const customerLang = await languageOf(ticket.telegramUserId)
            await bot.sendMessage(
              ticket.telegramUserId,
              `<b>${BOT_TEXT[customerLang].supportReplied}</b>\n\n${escapeHtml(match[2]!)}`,
              mainKeyboard(options.config, customerLang),
            )
            await bot.sendMessage(message.chat.id, t.replySent)
          }
        }
        return c.json({ ok: true })
      }

      if (command === '/broadcast' && isAdmin(tgId, resolved?.account)) {
        const body = text.replace(/^\/broadcast(?:@\w+)?\s*/i, '').trim()
        if (!body) await bot.sendMessage(message.chat.id, t.broadcastFormat)
        else {
          const accounts = (await options.telegramStore.listAccounts()).filter(
            (x) => x.notificationsEnabled,
          )
          // Bulk delivery must obey current AERA identity and tenant membership
          // just like individual state, sessions and scheduled notifications.
          const eligible = await Promise.all(
            accounts.map(async (account) => {
              try {
                return (await resolveAccount(account.telegramUserId))?.account ?? null
              } catch {
                return null
              }
            }),
          )
          const recipients = eligible.filter((row): row is TelegramAccount => row !== null)
          const results = await Promise.allSettled(
            recipients.map((x) =>
              bot.sendMessage(
                x.telegramUserId,
                `<b>AERA</b>\n\n${escapeHtml(body)}`,
                mainKeyboard(options.config, x.language),
              ),
            ),
          )
          await bot.sendMessage(
            message.chat.id,
            t.broadcastDone(
              results.filter((x) => x.status === 'fulfilled').length,
              recipients.length,
            ),
          )
        }
        return c.json({ ok: true })
      }

      if (command === '/alerts' || command === '/frequency') {
        if (!resolved)
          await bot.sendMessage(
            message.chat.id,
            t.alertFrequencyNoLink,
            mainKeyboard(options.config, lang),
          )
        else
          await bot.sendMessage(
            message.chat.id,
            t.alertFrequencyPrompt,
            alertFrequencyKeyboard(resolved.account.dataAlertIntervalMinutes, lang),
          )
      } else if (command === '/language') {
        if (!resolved)
          await bot.sendMessage(
            message.chat.id,
            t.languageNeedsLink,
            mainKeyboard(options.config, lang),
          )
        else await bot.sendMessage(message.chat.id, t.languagePrompt, languageKeyboard(lang))
      } else if (command === '/start' || command === '/app') {
        const name = escapeHtml(message.from.first_name)
        const body = resolved ? t.startLinked(name) : t.startUnlinked(name)
        await bot.sendMessage(message.chat.id, body, mainKeyboard(options.config, lang))
      } else if (
        (command === '/summary' || isSummaryButton(text) || isChangesButton(text)) &&
        resolved &&
        (await isFrozen(resolved.membership.workspaceId))
      ) {
        await bot.sendMessage(
          message.chat.id,
          workspaceFrozen(lang),
          mainKeyboard(options.config, lang),
        )
      } else if ((command === '/summary' || isSummaryButton(text)) && resolved) {
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        const { analysis, days } = await windowAnalysis(repo, now(), 7)
        const kpis = await resolveUserKpis(repo, resolved.account.userId, analysis)
        await bot.sendMessage(
          message.chat.id,
          composeSummary(analysis, days, lang, kpis.keys),
          mainKeyboard(options.config, lang),
        )
      } else if (isChangesButton(text) && resolved) {
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        const { analysis, days } = await windowAnalysis(repo, now(), 7)
        await bot.sendMessage(
          message.chat.id,
          answerChanges(analysis, days, lang),
          mainKeyboard(options.config, lang),
        )
      } else if (command === '/support') {
        await bot.sendMessage(message.chat.id, t.support, {
          inline_keyboard: [
            [{ text: t.writeSupport, web_app: { url: appUrl(options.config, 'support') } }],
          ],
        })
      } else if (!resolved) {
        await bot.sendMessage(message.chat.id, t.signInToSee, mainKeyboard(options.config, lang))
      } else if (isSetupRequest(text)) {
        // «Настрой под мою компанию»: AERA proposes the numbers and the schedule; nothing
        // changes until the user presses «Применить».
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        if (await isFrozen(repo.workspaceId))
          await bot.sendMessage(
            message.chat.id,
            workspaceFrozen(lang),
            mainKeyboard(options.config, lang),
          )
        else {
          const { analysis } = await windowAnalysis(repo, now(), 30)
          const plan = planCompanySetup(analysis)
          await bot.sendMessage(
            message.chat.id,
            setupPlanText(plan, lang),
            plan.sources.length === 0
              ? mainKeyboard(options.config, lang)
              : {
                  inline_keyboard: [
                    [
                      {
                        text: lang === 'en' ? 'Apply' : 'Применить',
                        callback_data: SETUP_APPLY_CALLBACK,
                      },
                      {
                        text: lang === 'en' ? 'Not now' : 'Не сейчас',
                        callback_data: SETUP_CANCEL_CALLBACK,
                      },
                    ],
                  ],
                },
          )
        }
      } else if (text.length === 0 || text.startsWith('/')) {
        // Stickers, photos, voice notes and unknown commands get the menu, not a data query.
        await bot.sendMessage(message.chat.id, t.openOrAsk, mainKeyboard(options.config, lang))
      } else {
        // Plain text is a question about the business. Numbers come from the semantic layer.
        const intent = interpretQuestion(text.slice(0, 500))
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        let reply = questionHelp(lang)
        // Same as Ask in the cabinet: the model answers from all imported data (12.11.2026).
        const channel =
          options.askModel && options.aiRequests
            ? await answerChannelQuestion({
                model: options.askModel,
                repo,
                message: text.slice(0, 500),
                locale: lang,
                at: now(),
                actorId: resolved.account.userId,
                actorRole: resolved.membership.role,
                aiRequests: options.aiRequests,
                frozen: await isFrozen(repo.workspaceId),
              })
            : null
        if (channel?.kind === 'model') reply = modelTextToTelegramHtml(channel.text)
        else if (channel && 'telegramHtml' in channel.outcome) reply = channel.outcome.telegramHtml
        else if (channel)
          reply =
            lang === 'en'
              ? 'Requested data is unavailable. Check your AERA workspace.'
              : 'Сейчас данные недоступны. Проверьте рабочее пространство в кабинете AERA.'
        else if (intent && (await isFrozen(repo.workspaceId))) reply = workspaceFrozen(lang)
        else if (intent?.kind === 'sources')
          reply = composeSources(await repo.listConnections(), lang)
        else if (intent) {
          const quota = await options.aiRequests?.consume(repo.workspaceId, now())
          if (quota && !quota.allowed) reply = aiLimitReached(quota.usage, lang)
          else {
            const { analysis, days } = await windowAnalysis(repo, now(), intent.days)
            reply =
              intent.kind === 'changes'
                ? answerChanges(analysis, days, lang)
                : intent.kind === 'investigation'
                  ? investigationText(investigateRevenue(analysis, { sources: [] }), days, lang)
                  : answerMetric(analysis, intent, days, lang)
          }
        }
        await bot.sendMessage(message.chat.id, reply, mainKeyboard(options.config, lang))
      }
    } catch (error) {
      console.error(
        '[telegram] webhook update failed',
        error instanceof Error ? error.message : error,
      )
    }
    return c.json({ ok: true })
  })
}

export async function configureTelegramBot(config: TelegramRuntimeConfig) {
  const bot = new TelegramBotApi(config.botToken)
  const webhookUrl = `${config.publicBaseUrl}/v1/telegram/webhook`
  const me = await bot.call<{ id: number; username?: string }>('getMe')
  // Name, descriptions, commands and the menu button are set in telegram-experience.ts.
  // In polling mode the poller removes the webhook itself (telegram-polling.ts).
  if (config.updateMode !== 'polling')
    await bot.call('setWebhook', {
      url: webhookUrl,
      secret_token: config.webhookSecret,
      allowed_updates: ['message', 'callback_query'],
      drop_pending_updates: false,
    })
  console.warn(
    `[telegram] configured @${me.username ?? me.id} -> ${
      config.updateMode === 'polling' ? 'long polling' : webhookUrl
    }`,
  )
}
