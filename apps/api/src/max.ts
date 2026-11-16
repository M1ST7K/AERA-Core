import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { MaxAccount, MaxLanguage, MaxStore } from '@aera/db'
import {
  DATA_ALERT_INTERVAL_MINUTES,
  dataAlertInterval,
  dataAlertIntervalLabel,
  isDataAlertIntervalMinutes,
} from './data-alert-frequency'
import {
  acceptedDelivery,
  rejectedDelivery,
  retryableDelivery,
  unknownDelivery,
  type AiRequestMeter,
  type DeliveryResult,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { analyzeWorkspace, resolveUserKpis } from '@aera/semantic-layer'
import type { ApiApp } from './app'
import { answerWorkspaceQuestion } from './ask-aera'
import { answerChannelQuestion, modelTextToPlain, type AskChannelModel } from './ask-aera-channel'
import { bearer, HttpError } from './http'
import type { MaxRuntimeConfig } from './max-config'
import { registerMaxMiniAppRoutes } from './max-miniapp'
import { composeSummary, windowFor } from './telegram-text'

const MAX_API = 'https://platform-api2.max.ru'
const LINK_TTL_MS = 15 * 60_000
const PAYLOAD_PREFIX = 'aera_'

function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function language(locale: unknown): MaxLanguage {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? 'en' : 'ru'
}

function safeStringId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value)) return value
  return null
}

function safeSecret(expected: string, actual: string | undefined): boolean {
  if (!actual) return false
  const a = Buffer.from(expected)
  const b = Buffer.from(actual)
  return a.length === b.length && timingSafeEqual(a, b)
}

export class MaxClient {
  constructor(
    private readonly config: MaxRuntimeConfig,
    private readonly doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  async sendText(chatId: string, text: string): Promise<DeliveryResult> {
    if (!/^[1-9]\d{0,19}$/.test(chatId) || !text.trim() || text.length > 4000)
      return rejectedDelivery('VALIDATION_FAILED')
    const url = new URL(`${MAX_API}/messages`)
    url.searchParams.set('chat_id', chatId)
    let response: Response
    try {
      response = await this.doFetch(url, {
        method: 'POST',
        headers: {
          Authorization: this.config.botToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      // The request may have reached MAX; blind retry could duplicate the message.
      return unknownDelivery('NETWORK_OUTCOME_UNKNOWN')
    }
    if (response.status === 429) return retryableDelivery('RATE_LIMITED')
    if (!response.ok) {
      if (response.status >= 500) return unknownDelivery(`HTTP_${response.status}`)
      return rejectedDelivery(`HTTP_${response.status}`)
    }
    const body = (await response.json().catch(() => null)) as {
      message?: { body?: { mid?: unknown } | null }
    } | null
    const mid = body?.message?.body?.mid
    return typeof mid === 'string' && mid.trim()
      ? acceptedDelivery(mid)
      : unknownDelivery('PROVIDER_MESSAGE_ID_MISSING')
  }

  async configureWebhook(): Promise<void> {
    const response = await this.doFetch(`${MAX_API}/subscriptions`, {
      method: 'POST',
      headers: {
        Authorization: this.config.botToken,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        url: `${this.config.publicBaseUrl}/v1/max/webhook`,
        update_types: ['bot_started', 'bot_stopped', 'dialog_removed', 'message_created'],
        secret: this.config.webhookSecret,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    const body = (await response.json().catch(() => null)) as {
      success?: boolean
      message?: string
    } | null
    if (!response.ok || body?.success !== true)
      throw new Error(`MAX webhook setup failed: ${body?.message ?? response.status}`)
  }

  /** Surface the supported commands in the MAX client's / menu. */
  async configureCommands(): Promise<void> {
    const response = await this.doFetch(`${MAX_API}/me/commands`, {
      method: 'PATCH',
      headers: { Authorization: this.config.botToken, 'content-type': 'application/json' },
      body: JSON.stringify({
        commands: [
          { name: 'start', description: 'Начать работу с AERA' },
          { name: 'help', description: 'Помощь и примеры запросов' },
          { name: 'status', description: 'Статус привязки к AERA' },
          { name: 'sources', description: 'Подключённые системы' },
          { name: 'summary', description: 'Сводка за неделю' },
          { name: 'changes', description: 'Что изменилось за неделю' },
          { name: 'alerts', description: 'Частота предупреждений о проблемах с данными' },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error(`MAX command registration: HTTP_${response.status}`)
  }
}

type MaxUser = {
  user_id?: unknown
  is_bot?: unknown
  first_name?: unknown
  last_name?: unknown
  username?: unknown
}

type MaxUpdate = {
  update_type?: unknown
  message?: {
    sender?: MaxUser
    recipient?: { chat_id?: unknown; chat_type?: unknown }
    body?: { mid?: unknown; text?: unknown }
  }
  timestamp?: unknown
  chat_id?: unknown
  user?: MaxUser
  payload?: unknown
  user_locale?: unknown
}

export type MaxRouteDeps = {
  auth: AuthService
  tenants: TenantStore
  store: MaxStore
  config?: MaxRuntimeConfig
  now?: () => Date
  isFrozen?: (workspaceId: string) => Promise<boolean>
  aiRequests?: AiRequestMeter
  /** The model for answers, as in the cabinet's Ask. */
  askModel?: AskChannelModel
  sendText?: (chatId: string, text: string) => Promise<DeliveryResult>
}

async function activeAccess(
  deps: MaxRouteDeps,
  authorization: string | undefined,
  workspaceId: string,
) {
  const { userId } = await deps.auth.resolveAccess(bearer(authorization))
  const membership = (await deps.tenants.listMemberships(userId)).find(
    (item) => item.workspaceId === workspaceId && item.status === 'active',
  )
  if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  const workspace = await (await deps.tenants.forWorkspace(workspaceId)).getWorkspace()
  if ((workspace.status ?? 'active') !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  return { userId }
}

export function registerMaxRoutes(app: ApiApp, deps: MaxRouteDeps): void {
  const now = deps.now ?? (() => new Date())
  const client = deps.config ? new MaxClient(deps.config) : undefined
  const sendText =
    deps.sendText ??
    (client ? (chatId: string, text: string) => client.sendText(chatId, text) : undefined)

  // The durable receipt deduplicates incoming events across restarts and API replicas.
  // An ambiguous outbound result is NOT retried: the message may already have reached MAX.
  const reply = async (chatId: string, text: string): Promise<void> => {
    if (!sendText) throw new Error('MAX_SENDER_NOT_CONFIGURED')
    let delivery: DeliveryResult
    try {
      delivery = await sendText(chatId, text.slice(0, 3900))
    } catch {
      // A thrown transport error has an ambiguous delivery outcome.
      return
    }
    if (delivery.kind === 'retryable') throw new Error('MAX_RATE_LIMITED')
  }

  const processMessage = async (
    update: MaxUpdate,
    maxUserId: string,
    chatId: string,
    text: string,
  ): Promise<void> => {
    const locale = language(update.user_locale)
    const help =
      locale === 'en'
        ? 'AERA: /status, /sources, /summary, /changes, /alerts. Ask about revenue, deals, customers or sources.'
        : 'AERA: /status, /sources, /summary, /changes, /alerts. Спросите о выручке, сделках, клиентах или подключениях.'
    const account = await deps.store.getAccount(maxUserId)
    const activeAccount =
      account && !account.stoppedAt && account.chatId === chatId ? account : null
    if (!activeAccount) {
      await reply(
        chatId,
        locale === 'en'
          ? 'Sign in to AERA and link MAX in notification settings. Never send passwords here.'
          : 'Войдите в кабинет AERA и привяжите MAX в настройках уведомлений. Не отправляйте сюда пароли.',
      )
      return
    }

    const memberships = await deps.tenants.listMemberships(activeAccount.userId)
    if (
      !memberships.some(
        (item) => item.workspaceId === activeAccount.workspaceId && item.status === 'active',
      )
    ) {
      await reply(
        chatId,
        locale === 'en'
          ? 'Workspace access is unavailable.'
          : 'Доступ к рабочему пространству недоступен.',
      )
      return
    }

    const repo = await deps.tenants.forWorkspace(activeAccount.workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') {
      await reply(
        chatId,
        locale === 'en' ? 'Workspace is unavailable.' : 'Рабочее пространство недоступно.',
      )
      return
    }

    const command = text.toLowerCase()
    if (command === '/start' || command === '/help') {
      await reply(chatId, help)
      return
    }
    if (command === '/status') {
      await reply(
        chatId,
        locale === 'en'
          ? 'MAX is linked to your AERA account.'
          : 'MAX привязан к вашему аккаунту AERA.',
      )
      return
    }

    if (command === '/alerts' || command.startsWith('/alerts ')) {
      const argument = text.slice('/alerts'.length).trim()
      if (argument) {
        const minutes = Number(argument)
        if (!isDataAlertIntervalMinutes(minutes) || !/^\d+$/.test(argument)) {
          await reply(
            chatId,
            locale === 'en'
              ? 'Choose a value from: ' +
                DATA_ALERT_INTERVAL_MINUTES.join(', ') +
                ' minutes. Example: /alerts 60'
              : 'Выберите интервал: ' +
                DATA_ALERT_INTERVAL_MINUTES.join(', ') +
                ' минут. Пример: /alerts 60',
          )
          return
        }
        await deps.store.setDataAlertInterval(maxUserId, minutes, now().toISOString())
        await reply(
          chatId,
          locale === 'en'
            ? `Data warning frequency saved: ${dataAlertIntervalLabel(minutes, locale)}.`
            : `Частота предупреждений сохранена: ${dataAlertIntervalLabel(minutes, locale)}.`,
        )
        return
      }
      const current = dataAlertInterval(activeAccount.dataAlertIntervalMinutes)
      await reply(
        chatId,
        (locale === 'en'
          ? 'Recurring data problem alerts. Current interval: '
          : 'Повторные предупреждения о проблемах с данными. Сейчас: ') +
          dataAlertIntervalLabel(current, locale) +
          (locale === 'en'
            ? '.\nSet: /alerts 10, /alerts 30, /alerts 60, /alerts 180, /alerts 360, /alerts 720, /alerts 1440.'
            : '.\nВыберите: /alerts 10, /alerts 30, /alerts 60, /alerts 180, /alerts 360, /alerts 720, /alerts 1440.'),
      )
      return
    }

    if (command === '/summary') {
      if (deps.isFrozen && (await deps.isFrozen(activeAccount.workspaceId))) {
        await reply(
          chatId,
          locale === 'en'
            ? 'Open AERA to renew access.'
            : 'Откройте AERA, чтобы восстановить доступ.',
        )
        return
      }
      const at = now()
      const window = windowFor(at, 7, workspace.entitlements.historyDays)
      const analysis = await analyzeWorkspace(repo, {
        period: window.period,
        comparison: window.comparison,
        now: at,
      })
      const kpis = await resolveUserKpis(repo, activeAccount.userId, analysis)
      const summary = composeSummary(analysis, window.days, activeAccount.language, kpis.keys)
        .replace(/<[^>]*>/g, '')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&')
      await reply(chatId, summary)
      return
    }

    const query =
      command === '/sources'
        ? locale === 'en'
          ? 'sources'
          : 'источники'
        : command === '/changes'
          ? locale === 'en'
            ? 'what changed this week'
            : 'что изменилось за неделю'
          : command.startsWith('/')
            ? ''
            : text.slice(0, 500)
    if (!query) {
      await reply(chatId, help)
      return
    }

    const frozen = deps.isFrozen ? await deps.isFrozen(activeAccount.workspaceId) : false
    const role = memberships.find(
      (item) => item.workspaceId === activeAccount.workspaceId && item.status === 'active',
    )?.role
    // Same as Ask in the cabinet: the model answers from all imported data (12.11.2026).
    const channel =
      deps.askModel && deps.aiRequests
        ? await answerChannelQuestion({
            model: deps.askModel,
            repo,
            message: query,
            locale: activeAccount.language,
            at: now(),
            actorId: activeAccount.userId,
            ...(role ? { actorRole: role } : {}),
            aiRequests: deps.aiRequests,
            frozen,
          })
        : null
    if (channel?.kind === 'model') {
      await reply(chatId, modelTextToPlain(channel.text))
      return
    }
    const outcome =
      channel?.outcome ??
      (await answerWorkspaceQuestion({
        repo,
        message: query,
        locale: activeAccount.language,
        at: now(),
        ...(deps.aiRequests ? { aiRequests: deps.aiRequests } : {}),
        ...(deps.isFrozen ? { frozen } : {}),
        actorId: activeAccount.userId,
      }))
    if (outcome.state === 'answered') {
      await reply(chatId, outcome.response.answer)
    } else if (outcome.state === 'limit' || outcome.state === 'frozen') {
      await reply(chatId, outcome.telegramHtml.replace(/<[^>]*>/g, ''))
    } else {
      await reply(
        chatId,
        locale === 'en'
          ? 'Requested data is unavailable. Check your AERA workspace.'
          : 'Сейчас данные недоступны. Проверьте рабочее пространство в кабинете AERA.',
      )
    }
  }

  const handleMessage = async (update: MaxUpdate): Promise<void> => {
    const message = update.message
    if (!message || message.recipient?.chat_type !== 'dialog' || message.sender?.is_bot === true)
      return
    const maxUserId = safeStringId(message.sender?.user_id)
    const chatId = safeStringId(message.recipient?.chat_id)
    const text = typeof message.body?.text === 'string' ? message.body.text.trim() : ''
    if (!maxUserId || !chatId || !text) return

    const mid = typeof message.body?.mid === 'string' ? message.body.mid : ''
    if (!mid || mid.length > 256) return
    const at = now().toISOString()
    if (!(await deps.store.claimInboundMessage(chatId, mid, at))) return

    try {
      await processMessage(update, maxUserId, chatId, text)
      await deps.store.completeInboundMessage(chatId, mid, now().toISOString())
    } catch (error) {
      await deps.store.releaseInboundMessage(chatId, mid)
      throw error
    }
  }

  app.get('/workspaces/:workspaceId/max', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const { userId } = await activeAccess(deps, c.req.header('authorization'), workspaceId)
    const account = await deps.store.getAccountByUserId(userId)
    const linked = Boolean(account && account.workspaceId === workspaceId && !account.stoppedAt)
    return c.json({
      configured: Boolean(deps.config),
      linked,
      account:
        linked && account
          ? {
              username: account.username,
              firstName: account.firstName,
              lastName: account.lastName,
              linkedAt: account.linkedAt,
              lastSeenAt: account.lastSeenAt,
            }
          : null,
    })
  })

  app.post('/workspaces/:workspaceId/max/link', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const { userId } = await activeAccess(deps, c.req.header('authorization'), workspaceId)
    if (!deps.config)
      throw new HttpError(422, 'CHANNEL_UNAVAILABLE', 'errors.validation', {
        channel: 'MAX_NOT_CONFIGURED',
      })
    if (deps.isFrozen && (await deps.isFrozen(workspaceId)))
      throw new HttpError(403, 'PRODUCT_ACCESS_READ_ONLY', 'errors.productAccessReadOnly')
    const token = randomBytes(24).toString('base64url')
    const at = now()
    await deps.store.insertGrant({
      tokenDigest: digest(token),
      workspaceId,
      userId,
      createdAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + LINK_TTL_MS).toISOString(),
      consumedAt: null,
    })
    const payload = `${PAYLOAD_PREFIX}${token}`
    return c.json(
      {
        expiresAt: new Date(at.getTime() + LINK_TTL_MS).toISOString(),
        deepLink: `https://max.ru/${encodeURIComponent(deps.config.botUsername)}?start=${encodeURIComponent(payload)}`,
      },
      201,
    )
  })

  app.delete('/workspaces/:workspaceId/max', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const { userId } = await activeAccess(deps, c.req.header('authorization'), workspaceId)
    if (deps.isFrozen && (await deps.isFrozen(workspaceId)))
      throw new HttpError(403, 'PRODUCT_ACCESS_READ_ONLY', 'errors.productAccessReadOnly')
    await deps.store.unlinkUser(workspaceId, userId)
    return c.body(null, 204)
  })

  app.post('/max/webhook', async (c) => {
    if (!deps.config) return c.json({ error: 'MAX_NOT_CONFIGURED' }, 404)
    if (!safeSecret(deps.config.webhookSecret, c.req.header('x-max-bot-api-secret')))
      return c.json({ error: 'UNAUTHORIZED' }, 401)
    const update = (await c.req.json().catch(() => null)) as MaxUpdate | null
    if (!update || typeof update.update_type !== 'string')
      return c.json({ error: 'VALIDATION_FAILED' }, 400)
    if (update.update_type === 'message_created') {
      try {
        await handleMessage(update)
      } catch {
        return c.json({ error: 'MAX_MESSAGE_RETRY' }, 503)
      }
      return c.json({ ok: true })
    }
    const maxUserId = safeStringId(update.user?.user_id)
    const chatId = safeStringId(update.chat_id)
    if (!maxUserId || !chatId) return c.json({ error: 'VALIDATION_FAILED' }, 400)
    const at = now().toISOString()

    if (update.update_type === 'bot_started') {
      const payload = typeof update.payload === 'string' ? update.payload : ''
      if (payload.startsWith(PAYLOAD_PREFIX)) {
        const token = payload.slice(PAYLOAD_PREFIX.length)
        if (!/^[A-Za-z0-9_-]{20,128}$/.test(token))
          return c.json({ error: 'LINK_TOKEN_INVALID' }, 400)
        const grant = await deps.store.consumeGrant(digest(token), at)
        if (!grant) return c.json({ error: 'LINK_TOKEN_INVALID' }, 409)
        const result = await deps.store.linkAccount({
          maxUserId,
          workspaceId: grant.workspaceId,
          userId: grant.userId,
          chatId,
          username:
            typeof update.user?.username === 'string' ? update.user.username.slice(0, 100) : null,
          firstName:
            typeof update.user?.first_name === 'string'
              ? update.user.first_name.slice(0, 200)
              : null,
          lastName:
            typeof update.user?.last_name === 'string' ? update.user.last_name.slice(0, 200) : null,
          language: language(update.user_locale),
          notificationsEnabled: true,
          digestEnabled: true,
          criticalAlertsEnabled: true,
          dataAlertIntervalMinutes: 10,
          lastDataAlertAt: null,
          lastAlertFingerprint: null,
          lastDigestDate: null,
          linkedAt: at,
          lastSeenAt: at,
          stoppedAt: null,
        })
        if (result !== 'linked') return c.json({ error: 'MAX_ACCOUNT_ALREADY_LINKED' }, 409)
        return c.json({ ok: true })
      }
      // A start without an AERA payload can only refresh an already verified binding.
      const existing = await deps.store.getAccount(maxUserId)
      if (!existing) return c.json({ ok: true })
      const refreshed: MaxAccount = {
        ...existing,
        chatId,
        username:
          typeof update.user?.username === 'string'
            ? update.user.username.slice(0, 100)
            : existing.username,
        firstName:
          typeof update.user?.first_name === 'string'
            ? update.user.first_name.slice(0, 200)
            : existing.firstName,
        lastName:
          typeof update.user?.last_name === 'string'
            ? update.user.last_name.slice(0, 200)
            : existing.lastName,
        language: language(update.user_locale),
        lastSeenAt: at,
        stoppedAt: null,
      }
      await deps.store.linkAccount(refreshed)
      return c.json({ ok: true })
    }

    if (update.update_type === 'bot_stopped' || update.update_type === 'dialog_removed') {
      await deps.store.stopAccount(maxUserId, at)
      return c.json({ ok: true })
    }

    return c.json({ ok: true })
  })

  registerMaxMiniAppRoutes(app, deps)
}

export async function configureMaxWebhook(
  config: MaxRuntimeConfig,
  doFetch?: typeof fetch,
): Promise<void> {
  await new MaxClient(config, doFetch).configureWebhook()
}

export async function configureMaxCommands(
  config: MaxRuntimeConfig,
  doFetch?: typeof fetch,
): Promise<void> {
  await new MaxClient(config, doFetch).configureCommands()
}
