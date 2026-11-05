import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { MaxAccount, MaxLanguage, MaxStore } from '@aera/db'
import {
  acceptedDelivery,
  rejectedDelivery,
  retryableDelivery,
  unknownDelivery,
  type DeliveryResult,
  type AiRequestMeter,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { ApiApp } from './app'
import { answerWorkspaceQuestion } from './ask-aera'
import { bearer, HttpError } from './http'
import type { MaxRuntimeConfig } from './max-config'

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
}

type MaxUser = {
  is_bot?: unknown
  user_id?: unknown
  first_name?: unknown
  last_name?: unknown
  username?: unknown
}

type MaxUpdate = {
  message?: {
    sender?: MaxUser
    recipient?: { chat_id?: unknown; chat_type?: unknown }
    body?: { text?: unknown; mid?: unknown } | null
  }
  update_type?: unknown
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
  sendText?: (chatId: string, text: string) => Promise<DeliveryResult>
  aiRequests?: AiRequestMeter
  config?: MaxRuntimeConfig
  now?: () => Date
  isFrozen?: (workspaceId: string) => Promise<boolean>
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

  // MAX retries failed webhook deliveries. An ambiguous outbound send must not
  // escalate to HTTP 500 and cause duplicate replies from a repeated webhook.
  async function reply(chatId: string, text: string): Promise<void> {
    if (!deps.sendText) return
    try {
      const outcome = await deps.sendText(chatId, text.slice(0, 3900))
      if (outcome.kind !== 'accepted')
        console.warn('[max] reply delivery not confirmed:', outcome.kind)
    } catch {
      console.warn('[max] reply delivery outcome unknown')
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
      const message = update.message
      // Never disclose workspace data to a group chat or channel.
      if (!message || message.recipient?.chat_type !== 'dialog' || message.sender?.is_bot === true)
        return c.json({ ok: true })
      const senderId = safeStringId(message.sender?.user_id)
      const dialogId = safeStringId(message.recipient.chat_id)
      const messageText = typeof message.body?.text === 'string' ? message.body.text.trim() : ''
      if (!senderId || !dialogId || !messageText) return c.json({ ok: true })
      const account = await deps.store.getAccount(senderId)
      if (!account || account.stoppedAt || account.chatId !== dialogId) {
        await reply(
          dialogId,
          'Здравствуйте! Чтобы получать сводки AERA и задавать вопросы, откройте кабинет https://aera-platform.ru и подключите MAX в настройках уведомлений.',
        )
        return c.json({ ok: true })
      }
      const membership = (await deps.tenants.listMemberships(account.userId)).find(
        (item) => item.workspaceId === account.workspaceId && item.status === 'active',
      )
      if (!membership) {
        await reply(dialogId, 'Доступ к рабочему пространству AERA больше не активен.')
        return c.json({ ok: true })
      }
      const repo = await deps.tenants.forWorkspace(account.workspaceId)
      const workspace = await repo.getWorkspace()
      if ((workspace.status ?? 'active') !== 'active') {
        await reply(dialogId, 'Рабочее пространство AERA сейчас недоступно.')
        return c.json({ ok: true })
      }
      const command = messageText.toLowerCase().split(/\s+/)[0]
      if (command === '/start' || command === '/help') {
        await reply(
          dialogId,
          account.language === 'en'
            ? 'AERA is connected. Ask about revenue, metrics, changes or sources. Commands: /status, /help. Data stays in your private dialog.'
            : 'AERA подключена. Спросите о выручке, метриках, изменениях или источниках. Команды: /status, /help. Данные доступны только в личном диалоге.',
        )
        return c.json({ ok: true })
      }
      if (command === '/status') {
        await reply(
          dialogId,
          account.language === 'en'
            ? `AERA connected. Workspace: ${workspace.name}.`
            : `AERA подключена. Рабочее пространство: ${workspace.name}.`,
        )
        return c.json({ ok: true })
      }
      if (command?.startsWith('/')) {
        await reply(
          dialogId,
          account.language === 'en'
            ? 'Unknown command. Use /help.'
            : 'Неизвестная команда. Используйте /help.',
        )
        return c.json({ ok: true })
      }
      const result = await answerWorkspaceQuestion({
        repo,
        message: messageText.slice(0, 500),
        locale: account.language,
        at: now(),
        actorId: account.userId,
        ...(deps.aiRequests ? { aiRequests: deps.aiRequests } : {}),
        ...(deps.isFrozen ? { frozen: await deps.isFrozen(account.workspaceId) } : {}),
      })
      const output =
        result.state === 'answered'
          ? result.response.answer
          : result.state === 'meter-unavailable'
            ? account.language === 'en'
              ? 'AERA analytics are temporarily unavailable.'
              : 'Аналитика AERA временно недоступна.'
            : result.state === 'not-found'
              ? account.language === 'en'
                ? 'Requested information was not found.'
                : 'Запрошенная информация не найдена.'
              : result.telegramHtml
                  .replace(/<[^>]*>/g, '')
                  .replaceAll('&lt;', '<')
                  .replaceAll('&gt;', '>')
                  .replaceAll('&amp;', '&')
      await reply(dialogId, output)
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
}

export async function configureMaxWebhook(
  config: MaxRuntimeConfig,
  doFetch?: typeof fetch,
): Promise<void> {
  await new MaxClient(config, doFetch).configureWebhook()
}
