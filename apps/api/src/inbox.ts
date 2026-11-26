import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  InboxChannel,
  InboxConversation,
  InboxConversationQuery,
  InboxAttentionFilter,
  InboxMessage,
  InboxStore,
} from '@aera/db'
import { MemoryIdempotencyStore } from '@aera/db'
import type { IdempotencyStore } from '@aera/domain'
import {
  crmDisplayName,
  isCrmPhone,
  workspaceRoleHasPermission,
  type CrmActor,
  type CrmRecord,
  type WorkspacePermission,
} from '@aera/domain'
import type { CredentialVault } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { isBroadcastStopWord, type MessengerSend } from './broadcasts'
import { cors } from 'hono/cors'
import type { CrmService } from './crm-service'
import { bearer, HttpError, jsonObject, type Env } from './http'
import type { LiveHub } from './live-events'
import { RateLimiter } from './rate-limit'
import {
  botReplies,
  BotSettingsError,
  parseBotSettings,
  storedBotSettings,
  type BotSettings,
} from './inbox-bot'
import { inboxAttention, INBOX_REPLY_SLA_MINUTES } from './inbox-attention'
import { siteChatWidgetScript } from './site-chat-widget'
import type { WazzupLabelInboxReader } from './wazzup-label-inbox'
import {
  WazzupLabelMessagingError,
  WazzupLabelOutboundFiles,
  type WazzupLabelMessaging,
} from './wazzup-label-messaging'
import type { TeamTenantStore } from './team'
import {
  inboxAdapters,
  InboxProviderError,
  isInboxProvider,
  type InboxAdapter,
  type InboxInbound,
  type InboxProviderKey,
} from './inbox-providers'

/**
 * Shared inbox (amoCRM/Kommo-style chats): customer messages from the workspace's own Telegram
 * and MAX bots and from Wazzup (WhatsApp, Instagram, VK, Avito, Telegram) land in one list, are
 * linked to a CRM contact and deal, and managers answer from the cabinet.
 */

export type InboxDeps = {
  /** Live updates for open cabinets; optional. */
  live?: LiveHub
  /** Idempotency-Key outcomes shared by every API instance; memory when absent (tests). */
  idempotency?: IdempotencyStore
  auth: AuthService
  store: TeamTenantStore
  inbox: InboxStore
  /** Read-only views over encrypted OAuth Label events; no plaintext duplication. */
  wazzupLabel?: WazzupLabelInboxReader
  /** Wazzup Label customer OAuth v2 outbound + live provider channel inventory. */
  labelMessaging?: WazzupLabelMessaging
  /** Files sent to Wazzup chats, offered to Wazzup by a signed expiring link. */
  labelFiles?: WazzupLabelOutboundFiles
  vault: CredentialVault
  /** CRM writer; without it chats are kept but no contact/deal is created. */
  crm?: CrmService
  /** Public API origin for provider webhooks, e.g. https://api.aera-platform.ru (no path). */
  publicBaseUrl?: string
  adapters?: Partial<Record<InboxProviderKey, InboxAdapter>>
  /**
   * AERA's own Meta app for Instagram Direct and Facebook Page chats: the app secret signs
   * webhooks, the verify token answers Meta's subscription check. Absent → those two are off.
   */
  meta?: { appSecret: string; verifyToken: string }
  now?: () => Date
  log?: (message: string, fields: Record<string, unknown>) => void
  /** A client wrote «СТОП» in a chat: called with the linked CRM contact (рассылки opt-out). */
  onStopWord?: (workspaceId: string, contactId: string) => Promise<void>
}

const MAX_CHANNELS = 10
/** Stored first results of native sends by idempotency key (sender, conversation, key). */
/** A send holds its key this long; a crashed instance's claim then lapses. */
const SEND_PENDING_MS = 2 * 60_000
/** A duplicate waits this long for the first send, polling the shared claim. */
const SEND_WAIT_MS = 15_000
const SEND_POLL_MS = 100
/** Replays of a finished send are answered for a day. */
const SEND_KEEP_MS = 24 * 60 * 60_000
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,200}$/
const TEXT_MAX = 4000
const PREVIEW_MAX = 140

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')

function secretMatches(expectedDigest: string, actual: string | undefined): boolean {
  if (!actual || actual.length > 256) return false
  const a = Buffer.from(expectedDigest, 'hex')
  const b = Buffer.from(digest(actual), 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)

const notFound = () => new HttpError(404, 'NOT_FOUND', 'errors.notFound')

const providerKey = (provider: InboxProviderKey) => `inbox:${provider}`

function webhookUrl(base: string, channel: { id: string; provider: string }, secret: string) {
  const root = `${base}/v1/inbox/hooks/${channel.provider}/${channel.id}`
  // Wazzup and VK cannot send a custom header, so their secret travels in the path.
  return channel.provider === 'wazzup' || channel.provider === 'vk_group'
    ? `${root}/${secret}`
    : root
}

function preview(text: string, attachments: InboxMessage['attachments']): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean) return clean.slice(0, PREVIEW_MAX)
  const first = attachments[0]
  return first ? `[${first.kind}]` : ''
}

const digits = (value: string | null | undefined) => (value ?? '').replace(/\D/g, '')

const samePhone = (a: string | null | undefined, b: string | null | undefined) => {
  const x = digits(a).slice(-10)
  const y = digits(b).slice(-10)
  return x.length >= 7 && x === y
}

const VISITOR = /^[A-Za-z0-9_-]{22,64}$/
const SITE_TEXT_MAX = 2000

const chatEndpoint = (base: string, channelId: string) => `${base}/v1/public/chat/${channelId}`

const channelDto = (channel: InboxChannel, base?: string) => ({
  id: channel.id,
  provider: channel.provider,
  name: channel.name,
  status: channel.status,
  autoCreateDeal: channel.autoCreateDeal,
  lastError: channel.lastError,
  lastInboundAt: channel.lastInboundAt,
  createdAt: channel.createdAt,
  /** The `<script src>` a client puts on their website for the site chat. */
  widgetUrl:
    channel.provider === 'site_chat' && base ? `${chatEndpoint(base, channel.id)}/widget.js` : null,
})

const messageDto = (message: InboxMessage) => ({
  id: message.id,
  direction: message.direction,
  body: message.body,
  attachments: message.attachments,
  authorUserId: message.authorUserId,
  authorName: message.authorName,
  status: message.status,
  error: message.error,
  sentAt: message.sentAt,
})

export function registerInboxRoutes(
  app: Hono<Env>,
  deps: InboxDeps,
): {
  ingest: (channel: InboxChannel, items: InboxInbound[]) => Promise<number>
  sendToContact: MessengerSend
} {
  const now = deps.now ?? (() => new Date())
  const adapters = { ...inboxAdapters(), ...deps.adapters }
  const log = deps.log ?? ((message, fields) => console.warn(message, fields))
  const system: CrmActor = { userId: null, origin: 'integration' }
  const labelSendLimiter = new RateLimiter(now, 12, 60_000)

  const idempotency = deps.idempotency ?? new MemoryIdempotencyStore()

  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', { required: permission })
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, workspaceId, userId, locale: workspace.locale }
  }

  const META_PROVIDERS = new Set<string>(['instagram', 'facebook'])
  const metaReady = Boolean(deps.meta?.appSecret && deps.meta.verifyToken)

  const tokenOf = (channel: InboxChannel): string => {
    const token = deps.vault.unseal(channel.credential)['token']
    if (!token) throw new HttpError(409, 'INBOX_CHANNEL_BROKEN', 'errors.conflict')
    return token
  }

  const conversationDto = (
    conversation: InboxConversation,
    channels: Map<string, InboxChannel>,
  ) => {
    const channel = channels.get(conversation.channelId)
    return {
      id: conversation.id,
      channelId: conversation.channelId,
      provider: channel?.provider ?? null,
      channelName: channel?.name ?? null,
      transport: conversation.transport,
      title: conversation.title,
      phone: conversation.phone,
      username: conversation.username,
      contactId: conversation.contactId,
      dealId: conversation.dealId,
      assigneeUserId: conversation.assigneeUserId,
      status: conversation.status,
      unreadCount: conversation.unreadCount,
      lastMessageAt: conversation.lastMessageAt,
      lastInboundAt: conversation.lastInboundAt ?? null,
      needsHumanReply: conversation.needsHumanReply === true,
      lastMessagePreview: conversation.lastMessagePreview,
      lastDirection: conversation.lastDirection,
    }
  }

  const channelMap = async (workspaceId: string) =>
    new Map((await deps.inbox.listChannels(workspaceId)).map((item) => [item.id, item]))

  // --- CRM linking --------------------------------------------------------------------------

  const findContact = async (workspaceId: string, phone: string | null) => {
    if (!deps.crm || !phone || digits(phone).length < 7) return null
    const { items: records } = await deps.crm.store.listRecords(workspaceId, 'contact', {
      q: digits(phone).slice(-4),
      sort: 'updatedAt',
      direction: 'desc',
      limit: 100,
    })
    return (
      records.find(
        (record: CrmRecord) => record.objectType === 'contact' && samePhone(record.phone, phone),
      ) ?? null
    )
  }

  const openDealFor = async (workspaceId: string, contactId: string) => {
    if (!deps.crm) return null
    const pipelines = await deps.crm.listPipelines(workspaceId)
    const openStages = new Set(
      pipelines.flatMap((p) => p.stages.filter((s) => s.kind === 'open').map((s) => s.id)),
    )
    const { items: records } = await deps.crm.store.listRecords(workspaceId, 'deal', {
      associatedWith: { type: 'contact', id: contactId },
      sort: 'updatedAt',
      direction: 'desc',
      limit: 20,
    })
    return (
      records.find(
        (record: CrmRecord) => record.objectType === 'deal' && openStages.has(record.stageId),
      ) ?? null
    )
  }

  const linkCrm = async (
    channel: InboxChannel,
    conversation: InboxConversation,
    item: InboxInbound,
  ) => {
    const crm = deps.crm
    if (!crm) return
    const workspaceId = channel.workspaceId
    let contact = await findContact(workspaceId, conversation.phone ?? item.phone)
    if (!contact) {
      const name = (item.fromName ?? item.username ?? '').trim()
      const [first, ...rest] = name.split(/\s+/)
      const phone = conversation.phone ?? item.phone
      const created = await crm.create(
        workspaceId,
        'contact',
        {
          firstName: (first || conversation.title || 'Клиент').slice(0, 100),
          ...(rest.length ? { lastName: rest.join(' ').slice(0, 100) } : {}),
          ...(phone && isCrmPhone(phone) ? { phone } : {}),
        },
        system,
        { scope: 'inbox', key: `${conversation.id}:contact` },
      )
      contact = created.record
    }
    let deal = await openDealFor(workspaceId, contact.id)
    if (!deal && channel.autoCreateDeal) {
      const created = await crm.create(
        workspaceId,
        'deal',
        { name: `Обращение: ${crmDisplayName(contact)}`.slice(0, 200) },
        system,
        { scope: 'inbox', key: `${conversation.id}:deal` },
      )
      deal = created.record
      if (created.created)
        await crm.associate(
          workspaceId,
          { type: 'deal', id: deal.id },
          { type: 'contact', id: contact.id },
          null,
          system,
        )
    }
    await deps.inbox.updateConversation(workspaceId, conversation.id, {
      contactId: contact.id,
      dealId: deal?.id ?? null,
    })
  }

  // --- Inbound ------------------------------------------------------------------------------

  /** Sends one text into a chat and stores it; a manager's reply or the bot's. */
  const sendOut = async (
    channel: InboxChannel,
    conversation: InboxConversation,
    text: string,
    author: { userId: string | null; name: string | null },
  ): Promise<InboxMessage> => {
    const result = await adapters[channel.provider as InboxProviderKey].send(
      tokenOf(channel),
      conversation,
      text,
    )
    const at = now().toISOString()
    const message: InboxMessage = {
      id: `inm_${randomUUID()}`,
      workspaceId: channel.workspaceId,
      conversationId: conversation.id,
      direction: 'out',
      externalMessageId: result.state === 'sent' ? result.externalMessageId : null,
      body: text,
      attachments: [],
      authorUserId: author.userId,
      authorName: author.name,
      status: result.state === 'sent' ? 'sent' : result.state,
      error: result.state === 'sent' ? null : result.error,
      sentAt: at,
      createdAt: at,
    }
    // A provider echo may already have stored this message id; then that row stands.
    await deps.inbox.insertMessage(message)
    deps.live?.publish(channel.workspaceId, { type: 'inbox', conversationId: conversation.id })
    // Failure/recovery is a durable state transition, not a timestamp guess.
    // Unknown provider outcomes must never clear a confirmed failure.
    if (result.state === 'failed')
      await deps.inbox.updateConversation(channel.workspaceId, conversation.id, {
        deliveryFailed: true,
        updatedAt: at,
      })
    // A network-unknown outcome is not a verified reply: preserve the customer's
    // pending state and the unresolved failure until an explicit send or provider echo.
    if (result.state === 'sent')
      await deps.inbox.updateConversation(channel.workspaceId, conversation.id, {
        deliveryFailed: false,
        lastMessageAt: at,
        lastMessagePreview: preview(text, []),
        lastDirection: 'out',
        // The bot answering does not mean a manager has read the chat.
        ...(author.userId
          ? {
              unreadCount: 0,
              needsHumanReply: false,
              ...(conversation.assigneeUserId ? {} : { assigneeUserId: author.userId }),
            }
          : {}),
        updatedAt: at,
      })
    if (result.state === 'failed' && result.error.startsWith('HTTP_401'))
      await deps.inbox.updateChannel(channel.id, {
        status: 'error',
        lastError: 'TOKEN_REJECTED',
        updatedAt: at,
      })
    return message
  }

  /** The chat bot's turn after fresh inbound messages; a failure never loses the message. */
  const runBot = async (channel: InboxChannel, inbound: InboxMessage[]) => {
    try {
      if (!isInboxProvider(channel.provider)) return
      const settings = storedBotSettings(await deps.inbox.getBotSettings(channel.workspaceId))
      if (!settings.enabled) return
      for (const message of inbound) {
        const history = await deps.inbox.listMessages(channel.workspaceId, message.conversationId, {
          limit: 50,
        })
        const replies = botReplies({
          settings,
          channelId: channel.id,
          history,
          inbound: message,
          now: now(),
        })
        if (!replies.length) continue
        const conversation = await deps.inbox.getConversation(
          channel.workspaceId,
          message.conversationId,
        )
        if (!conversation) continue
        for (const text of replies)
          await sendOut(channel, conversation, text, { userId: null, name: settings.name })
      }
    } catch (error) {
      log('inbox.bot_failed', {
        workspaceId: channel.workspaceId,
        error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
      })
    }
  }

  const ingest = async (channel: InboxChannel, items: InboxInbound[]): Promise<number> => {
    let stored = 0
    const answer = new Map<string, InboxMessage>()
    for (const item of items) {
      const at = now().toISOString()
      const title =
        item.fromName ??
        (item.username ? `@${item.username}` : null) ??
        item.phone ??
        item.externalChatId
      const conversation = await deps.inbox.upsertConversation({
        id: `inc_${randomUUID()}`,
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        transport: item.transport,
        externalChannelId: item.externalChannelId,
        externalChatId: item.externalChatId,
        title: title.slice(0, 200),
        phone: item.phone,
        username: item.username,
        contactId: null,
        dealId: null,
        assigneeUserId: null,
        status: 'open',
        unreadCount: 0,
        lastMessageAt: item.sentAt,
        lastInboundAt: item.echo ? null : item.sentAt,
        needsHumanReply: !item.echo,
        lastMessagePreview: '',
        lastDirection: item.echo ? 'out' : 'in',
        createdAt: at,
        updatedAt: at,
      })
      const inboundMessage: InboxMessage = {
        id: `inm_${randomUUID()}`,
        workspaceId: channel.workspaceId,
        conversationId: conversation.id,
        direction: item.echo ? 'out' : 'in',
        externalMessageId: item.externalMessageId,
        body: item.text,
        attachments: item.attachments,
        authorUserId: null,
        authorName: item.echo ? null : item.fromName,
        status: item.echo ? 'sent' : 'received',
        error: null,
        sentAt: item.sentAt,
        createdAt: at,
      }
      const inserted = await deps.inbox.insertMessage(inboundMessage)
      if (!inserted) continue
      stored += 1
      deps.live?.publish(channel.workspaceId, { type: 'inbox', conversationId: conversation.id })
      if (!item.echo) answer.set(conversation.id, inboundMessage)
      const newest = item.sentAt >= conversation.lastMessageAt || !conversation.lastMessagePreview
      await deps.inbox.updateConversation(channel.workspaceId, conversation.id, {
        ...(newest
          ? {
              lastMessageAt: item.sentAt,
              lastMessagePreview: preview(item.text, item.attachments),
              lastDirection: item.echo ? 'out' : 'in',
            }
          : {}),
        ...(!item.echo ? { status: 'open' as const } : {}),
        ...(!item.echo && (!conversation.lastInboundAt || item.sentAt > conversation.lastInboundAt)
          ? { lastInboundAt: item.sentAt }
          : {}),
        // A delayed old webhook must not reopen a request already answered by a human.
        ...(!item.echo && (newest || conversation.needsHumanReply === true)
          ? { needsHumanReply: true }
          : {}),
        ...(item.echo && newest ? { deliveryFailed: false } : {}),
        ...(!conversation.phone && item.phone ? { phone: item.phone } : {}),
        ...(!conversation.username && item.username ? { username: item.username } : {}),
        ...(item.fromName && conversation.title === item.externalChatId
          ? { title: item.fromName.slice(0, 200) }
          : {}),
        updatedAt: at,
      })
      if (item.echo) continue
      await deps.inbox.bumpUnread(channel.workspaceId, conversation.id)
      if (!conversation.contactId)
        try {
          await linkCrm(channel, { ...conversation, phone: conversation.phone ?? item.phone }, item)
        } catch (error) {
          // The chat itself is stored; a CRM hiccup must not make the provider resend it.
          log('inbox.crm_link_failed', {
            workspaceId: channel.workspaceId,
            conversationId: conversation.id,
            error: error instanceof Error ? error.message : 'unknown',
          })
        }
    }
    if (deps.onStopWord)
      for (const message of answer.values()) {
        if (!isBroadcastStopWord(message.body)) continue
        const chat = await deps.inbox.getConversation(channel.workspaceId, message.conversationId)
        if (chat?.contactId)
          await deps.onStopWord(channel.workspaceId, chat.contactId).catch(() => undefined)
      }
    if (answer.size) await runBot(channel, [...answer.values()])
    if (stored > 0)
      await deps.inbox.updateChannel(channel.id, {
        lastInboundAt: now().toISOString(),
        ...(channel.status !== 'active' ? { status: 'active' as const, lastError: null } : {}),
      })
    return stored
  }

  const hook = async (c: Context<Env>, provider: InboxProviderKey, secret: string | undefined) => {
    const channel = await deps.inbox.getChannel(c.req.param('channelId') ?? '')
    if (
      !channel ||
      channel.provider !== provider ||
      !secretMatches(channel.webhookSecretDigest, secret)
    )
      return c.json({ error: 'NOT_FOUND' }, 404)
    const body = (await c.req.json().catch(() => null)) as unknown
    if (body === null) return c.json({ error: 'VALIDATION_FAILED' }, 400)
    // Wazzup checks a new webhook address with {"test": true} and expects 200.
    if (provider === 'wazzup' && (body as { test?: unknown }).test === true)
      return c.json({ ok: true })
    const items = adapters[provider].parse(body, now().toISOString())
    try {
      await ingest(channel, items)
    } catch (error) {
      log('inbox.ingest_failed', {
        channelId: channel.id,
        error: error instanceof Error ? error.message : 'unknown',
      })
      return c.json({ error: 'INBOX_RETRY' }, 503)
    }
    return c.json({ ok: true })
  }

  app.post('/inbox/hooks/telegram_bot/:channelId', (c) =>
    hook(c, 'telegram_bot', c.req.header('x-telegram-bot-api-secret-token')),
  )
  app.post('/inbox/hooks/max_bot/:channelId', (c) =>
    hook(c, 'max_bot', c.req.header('x-max-bot-api-secret')),
  )
  app.post('/inbox/hooks/wazzup/:channelId/:secret', (c) =>
    hook(c, 'wazzup', c.req.param('secret')),
  )

  // VK Callback API: answers «confirmation» with the community's code and every event with
  // plain «ok», otherwise VK keeps retrying.
  app.post('/inbox/hooks/vk_group/:channelId/:secret', async (c) => {
    const channel = await deps.inbox.getChannel(c.req.param('channelId') ?? '')
    if (
      !channel ||
      channel.provider !== 'vk_group' ||
      !secretMatches(channel.webhookSecretDigest, c.req.param('secret'))
    )
      return c.text('not found', 404)
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') return c.text('bad request', 400)
    if (body['type'] === 'confirmation') {
      const code = deps.vault.unseal(channel.credential)['confirmation']
      return c.text(code ?? '', code ? 200 : 404)
    }
    if (channel.externalId && String(body['group_id'] ?? '') !== channel.externalId)
      return c.text('ok')
    try {
      await ingest(channel, adapters.vk_group.parse(body, now().toISOString()))
    } catch (error) {
      log('inbox.ingest_failed', {
        channelId: channel.id,
        error: error instanceof Error ? error.message : 'unknown',
      })
      return c.text('retry', 503)
    }
    return c.text('ok')
  })

  // Meta (Instagram Direct, Facebook Page): one app-level address for every workspace.
  app.get('/inbox/hooks/meta', (c) => {
    const expected = deps.meta?.verifyToken
    const given = c.req.query('hub.verify_token') ?? ''
    if (
      !metaReady ||
      !expected ||
      c.req.query('hub.mode') !== 'subscribe' ||
      given.length !== expected.length ||
      !timingSafeEqual(Buffer.from(given), Buffer.from(expected))
    )
      return c.text('forbidden', 403)
    return c.text(c.req.query('hub.challenge') ?? '')
  })

  app.post('/inbox/hooks/meta', async (c) => {
    if (!metaReady || !deps.meta) return c.json({ error: 'NOT_FOUND' }, 404)
    const raw = await c.req.text()
    if (raw.length > 1_000_000) return c.json({ error: 'VALIDATION_FAILED' }, 413)
    const signature = c.req.header('x-hub-signature-256') ?? ''
    const expected = `sha256=${createHmac('sha256', deps.meta.appSecret).update(raw, 'utf8').digest('hex')}`
    if (
      signature.length !== expected.length ||
      !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
    )
      return c.json({ error: 'SIGNATURE_INVALID' }, 401)
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return c.json({ error: 'VALIDATION_FAILED' }, 400)
    }
    const object = (body as { object?: unknown } | null)?.object
    const provider = object === 'instagram' ? 'instagram' : object === 'page' ? 'facebook' : null
    if (!provider) return c.json({ ok: true })
    const items = adapters[provider].parse(body, now().toISOString())
    const byAccount = new Map<string, InboxInbound[]>()
    for (const item of items)
      byAccount.set(item.externalChannelId, [
        ...(byAccount.get(item.externalChannelId) ?? []),
        item,
      ])
    try {
      for (const [accountId, batch] of byAccount)
        for (const channel of await deps.inbox.findChannelsByExternalId(provider, accountId))
          await ingest(channel, batch)
    } catch (error) {
      log('inbox.ingest_failed', {
        provider,
        error: error instanceof Error ? error.message : 'unknown',
      })
      return c.json({ error: 'INBOX_RETRY' }, 503)
    }
    return c.json({ ok: true })
  })

  // --- Chat on the client's website -----------------------------------------------------------

  const visitorLimiter = new RateLimiter(now, 20, 10 * 60_000)
  const siteLimiter = new RateLimiter(now, 600, 10 * 60_000)
  app.use(
    '/public/chat/*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST'],
      allowHeaders: ['content-type'],
      maxAge: 86_400,
    }),
  )

  const siteChannel = async (channelId: string) => {
    const channel = await deps.inbox.getChannel(channelId)
    if (!channel || channel.provider !== 'site_chat') throw notFound()
    const workspace = await (await deps.store.forWorkspace(channel.workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') throw notFound()
    return channel
  }

  /** What a visitor may see of their own chat: text, side and time; never who answered. */
  const visitorMessages = async (channel: InboxChannel, visitor: string) => {
    const conversation = await deps.inbox.findConversation(channel.id, '', visitor)
    if (!conversation) return []
    const rows = await deps.inbox.listMessages(channel.workspaceId, conversation.id, { limit: 100 })
    return rows
      .filter((item) => item.status !== 'failed' && item.body.trim())
      .map((item) => ({
        id: item.id,
        direction: item.direction,
        body: item.body,
        sentAt: item.sentAt,
      }))
  }

  app.get('/public/chat/:channelId/widget.js', async (c) => {
    const channel = await deps.inbox.getChannel(c.req.param('channelId'))
    const base = deps.publicBaseUrl
    const script =
      channel?.provider === 'site_chat' && base
        ? siteChatWidgetScript({ endpoint: chatEndpoint(base, channel.id), channelId: channel.id })
        : '/* AERA chat is not connected */'
    return c.body(script, 200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=300',
    })
  })

  app.get('/public/chat/:channelId/messages', async (c) => {
    const visitor = c.req.query('visitor') ?? ''
    if (!VISITOR.test(visitor)) throw invalid({ visitor: 'INVALID' })
    const channel = await siteChannel(c.req.param('channelId'))
    c.header('cache-control', 'no-store')
    return c.json({ messages: await visitorMessages(channel, visitor) })
  })

  app.post('/public/chat/:channelId/messages', async (c) => {
    const body = await jsonObject(c)
    const visitor = typeof body['visitor'] === 'string' ? body['visitor'] : ''
    const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
    const field = (key: string, max: number) =>
      typeof body[key] === 'string' && body[key].trim() ? body[key].trim().slice(0, max) : null
    const problems: Record<string, string> = {}
    if (!VISITOR.test(visitor)) problems['visitor'] = 'INVALID'
    if (!text || text.length > SITE_TEXT_MAX) problems['text'] = text ? 'TOO_LONG' : 'REQUIRED'
    const phone = field('phone', 30)
    if (phone && !isCrmPhone(phone)) problems['phone'] = 'INVALID'
    if (Object.keys(problems).length) throw invalid(problems)
    const channel = await siteChannel(c.req.param('channelId'))
    if (!siteLimiter.allow(channel.id) || !visitorLimiter.allow(`${channel.id}:${visitor}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const page = field('page', 500)
    // The page of the first message tells the manager where the question came from.
    const fresh = !(await deps.inbox.findConversation(channel.id, '', visitor))
    const link = fresh && page && /^https?:\/\/[^\s]+$/.test(page) ? page : null
    await ingest(channel, [
      {
        externalChannelId: '',
        externalChatId: visitor,
        transport: 'site',
        externalMessageId: `site_${randomUUID()}`,
        text,
        attachments: link
          ? [{ kind: 'page', name: link.replace(/^https?:\/\//, '').slice(0, 120), url: link }]
          : [],
        fromName: field('name', 100),
        phone,
        username: null,
        sentAt: now().toISOString(),
        echo: false,
      },
    ])
    c.header('cache-control', 'no-store')
    return c.json({ messages: await visitorMessages(channel, visitor) }, 201)
  })

  // --- Channels -----------------------------------------------------------------------------

  const base = '/workspaces/:workspaceId/inbox'

  app.get(`${base}/channels`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    const [channels, label] = await Promise.all([
      deps.inbox.listChannels(workspaceId),
      deps.wazzupLabel?.read(workspaceId),
    ])
    const labelChannels = await Promise.all(
      (label?.channels ?? []).map(async (source) => {
        if (!deps.labelMessaging) return source
        try {
          const remote = await deps.labelMessaging.channels(workspaceId, source.sourceConnectionId)
          return {
            ...source,
            availableTransports: [
              ...new Set(remote.filter((ch) => ch.active).map((ch) => ch.transport)),
            ],
            pendingTransports: [
              ...new Set(remote.filter((ch) => !ch.active).map((ch) => ch.transport)),
            ],
          }
        } catch {
          // Provider failures must not hide saved history or imply live outbound.
          return { ...source, availableTransports: [], pendingTransports: [] }
        }
      }),
    )
    return c.json({
      channels: [...channels.map((item) => channelDto(item, deps.publicBaseUrl)), ...labelChannels],
      connectable: Boolean(deps.publicBaseUrl),
      /** Instagram and Facebook need AERA's Meta app; off until it is configured. */
      metaConnectable: Boolean(deps.publicBaseUrl) && metaReady,
    })
  })

  app.post(`${base}/channels`, async (c) => {
    const { workspaceId, userId, repo } = await access(c, 'crm.settings')
    const body = await jsonObject(c)
    const provider = body['provider']
    // The site chat has no outside provider and so no token.
    const token =
      provider === 'site_chat'
        ? 'site_chat'
        : typeof body['token'] === 'string'
          ? body['token'].trim()
          : ''
    const problems: Record<string, string> = {}
    if (!isInboxProvider(provider)) problems['provider'] = 'INVALID'
    if (!token || token.length > 256) problems['token'] = 'REQUIRED'
    const name =
      typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : null
    if (name && name.length > 80) problems['name'] = 'INVALID'
    if ('autoCreateDeal' in body && typeof body['autoCreateDeal'] !== 'boolean')
      problems['autoCreateDeal'] = 'INVALID'
    if (Object.keys(problems).length || !isInboxProvider(provider)) throw invalid(problems)
    if (!deps.publicBaseUrl)
      throw new HttpError(503, 'INBOX_NOT_CONFIGURED', 'errors.serviceUnavailable')
    if (META_PROVIDERS.has(provider) && !metaReady)
      throw new HttpError(503, 'INBOX_META_NOT_CONFIGURED', 'errors.serviceUnavailable')
    const existing = await deps.inbox.listChannels(workspaceId)
    if (existing.length >= MAX_CHANNELS)
      throw new HttpError(409, 'INBOX_CHANNEL_LIMIT', 'errors.conflict', {
        limit: String(MAX_CHANNELS),
      })

    const adapter = adapters[provider]
    let account
    try {
      account = await adapter.verify(token)
    } catch (error) {
      const code = error instanceof InboxProviderError ? error.code : 'TOKEN_REJECTED'
      throw new HttpError(
        code === 'PROVIDER_UNAVAILABLE' ? 502 : 400,
        `INBOX_${code}`,
        'errors.validation',
        {
          token: code,
        },
      )
    }
    if (
      account.externalId &&
      existing.some((item) => item.provider === provider && item.externalId === account.externalId)
    )
      throw new HttpError(409, 'INBOX_CHANNEL_EXISTS', 'errors.conflict')

    const at = now().toISOString()
    const id = `inch_${randomUUID()}`
    const secret = randomBytes(32).toString('base64url')
    const channel: InboxChannel = {
      id,
      workspaceId,
      provider,
      name: name ?? account.name,
      status: 'active',
      externalId: account.externalId,
      credential: deps.vault.seal(
        { workspaceId, connectionId: id, providerKey: providerKey(provider) },
        { ...(account.extra ?? {}), token },
        at,
      ),
      webhookSecretDigest: digest(secret),
      autoCreateDeal: body['autoCreateDeal'] !== false,
      lastError: null,
      lastInboundAt: null,
      createdBy: userId,
      createdAt: at,
      updatedAt: at,
    }
    // Stored first: Wazzup calls the new address with a test request while we register it.
    await deps.inbox.insertChannel(channel)
    try {
      await adapter.connectWebhook(token, {
        url: META_PROVIDERS.has(provider)
          ? `${deps.publicBaseUrl}/v1/inbox/hooks/meta`
          : webhookUrl(deps.publicBaseUrl, channel, secret),
        secret,
        accountId: account.externalId,
      })
    } catch {
      await deps.inbox.deleteChannel(workspaceId, id)
      throw new HttpError(502, 'INBOX_WEBHOOK_FAILED', 'errors.serviceUnavailable')
    }
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'connection_created',
      targetType: 'inbox_channel',
      targetId: id,
      at,
      details: { provider },
    })
    return c.json({ channel: channelDto(channel, deps.publicBaseUrl) }, 201)
  })

  app.patch(`${base}/channels/:channelId`, async (c) => {
    const { workspaceId } = await access(c, 'crm.settings')
    const channel = await deps.inbox.getChannel(c.req.param('channelId'))
    if (!channel || channel.workspaceId !== workspaceId) throw notFound()
    const body = await jsonObject(c)
    const patch: { name?: string; autoCreateDeal?: boolean } = {}
    if ('name' in body) {
      const value = typeof body['name'] === 'string' ? body['name'].trim() : ''
      if (!value || value.length > 80) throw invalid({ name: 'INVALID' })
      patch.name = value
    }
    if ('autoCreateDeal' in body) {
      if (typeof body['autoCreateDeal'] !== 'boolean') throw invalid({ autoCreateDeal: 'INVALID' })
      patch.autoCreateDeal = body['autoCreateDeal']
    }
    await deps.inbox.updateChannel(channel.id, { ...patch, updatedAt: now().toISOString() })
    return c.json({ channel: channelDto({ ...channel, ...patch }, deps.publicBaseUrl) })
  })

  app.delete(`${base}/channels/:channelId`, async (c) => {
    const { workspaceId, userId, repo } = await access(c, 'crm.settings')
    const channel = await deps.inbox.getChannel(c.req.param('channelId'))
    if (!channel || channel.workspaceId !== workspaceId) throw notFound()
    if (isInboxProvider(channel.provider) && deps.publicBaseUrl)
      try {
        await adapters[channel.provider].disconnectWebhook(tokenOf(channel), {
          url: webhookUrl(deps.publicBaseUrl, channel, ''),
          secret: '',
          accountId: channel.externalId,
        })
      } catch {
        // The stored secret is deleted below, so a leftover webhook can no longer deliver.
      }
    await deps.inbox.deleteChannel(workspaceId, channel.id)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'connection_removed',
      targetType: 'inbox_channel',
      targetId: channel.id,
      at: now().toISOString(),
      details: { provider: channel.provider },
    })
    return c.json({ ok: true })
  })

  // Chat presentation is scoped to this tenant and never overwrites provider data.
  const isHidden = (
    item: { lastMessageAt: string },
    view: { hiddenAt: string | null } | undefined | null,
  ) => Boolean(view?.hiddenAt && Date.parse(view.hiddenAt) >= Date.parse(item.lastMessageAt))
  const withView = <T extends { title: string }>(
    item: T,
    view: { displayName: string | null } | null | undefined,
  ): T => (view?.displayName ? { ...item, title: view.displayName } : item)
  const confirmedConversation = async (workspaceId: string, id: string) => {
    if (id.startsWith('wlchat_') && deps.wazzupLabel) {
      const snapshot = await deps.wazzupLabel.read(workspaceId)
      const chat = snapshot.conversations.find((item) => item.id === id)
      if (!chat) throw notFound()
      return { virtual: true as const, chat }
    }
    const conversation = await deps.inbox.getConversation(workspaceId, id)
    if (!conversation) throw notFound()
    return { virtual: false as const, chat: conversation }
  }

  // --- Conversations ------------------------------------------------------------------------

  app.get(`${base}/conversations`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.read')
    const param = (key: string) => c.req.query(key)?.trim() || undefined
    const status = param('status')
    const assignee = param('assignee')
    const attention = param('attention')
    const search = param('q')
    const visibility = param('visibility') ?? 'active'
    const rawLimit = param('limit')
    const limit = rawLimit === undefined ? 50 : Number(rawLimit)
    const problems: Record<string, string> = {}
    if (status && status !== 'open' && status !== 'closed') problems['status'] = 'INVALID'
    if (visibility !== 'active' && visibility !== 'hidden') problems['visibility'] = 'INVALID'
    if (assignee && assignee !== 'me' && assignee !== 'none') problems['assignee'] = 'INVALID'
    if (
      search &&
      (search.length > 100 ||
        Array.from(search).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
    )
      problems['q'] = 'INVALID'
    if (attention && !(['new', 'reply', 'high', 'problems'] as string[]).includes(attention))
      problems['attention'] = 'INVALID'
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) problems['limit'] = 'INVALID'
    if (Object.keys(problems).length) throw invalid(problems)
    const contactId = param('contactId')
    const dealId = param('dealId')
    const channelId = param('channelId')
    const at = now()
    const overdueAt = new Date(at.getTime() - INBOX_REPLY_SLA_MINUTES * 60_000).toISOString()
    const query: InboxConversationQuery = {
      limit,
      visibility: visibility as 'active' | 'hidden',
      overdueAt,
      ...(search ? { search } : {}),
      ...(attention ? { attention: attention as InboxAttentionFilter } : {}),
      ...(status ? { status: status as 'open' | 'closed' } : {}),
      ...(contactId ? { contactId } : {}),
      ...(dealId ? { dealId } : {}),
      ...(channelId ? { channelId } : {}),
      ...(assignee === 'me'
        ? { assigneeUserId: userId }
        : assignee === 'none'
          ? { assigneeUserId: null }
          : {}),
    }
    const [conversations, channels, unread, label, views, nativeSummary] = await Promise.all([
      deps.inbox.listConversations(workspaceId, query),
      channelMap(workspaceId),
      deps.inbox.countUnread(workspaceId),
      deps.wazzupLabel?.read(workspaceId),
      deps.inbox.listConversationViews(workspaceId),
      deps.inbox.summarizeConversations(workspaceId, userId, overdueAt),
    ])
    const presentation = new Map(views.map((view) => [view.conversationId, view]))
    const labelChannels = new Map((label?.channels ?? []).map((channel) => [channel.id, channel]))
    const failures = new Set(
      await deps.inbox.failedOutboundSinceLatest(
        workspaceId,
        conversations.map((item) => item.id),
      ),
    )
    const attentionFor = (item: {
      id: string
      channelId: string
      status: 'open' | 'closed'
      unreadCount: number
      lastDirection: 'in' | 'out'
      lastMessageAt: string
      lastInboundAt?: string | null
      needsHumanReply?: boolean
      readOnly?: boolean
    }) =>
      inboxAttention(item, {
        now: at,
        channelError: item.id.startsWith('wlchat_')
          ? labelChannels.get(item.channelId)?.status === 'error'
          : channels.get(item.channelId)?.status === 'error',
        failedOutbound: failures.has(item.id),
      })
    const overview = { ...nativeSummary }
    // Label is a separate encrypted provider archive. Never claim replies are due when
    // the recipient adapter has not yet verified outbound capability.
    for (const chat of label?.conversations ?? []) {
      if (isHidden(chat, presentation.get(chat.id))) continue
      const indicators = attentionFor(chat)
      overview.total++
      if (chat.assigneeUserId === null) overview.unassigned++
      if (chat.status === 'closed') overview.closed++
      if (indicators.new) overview.new++
      if (indicators.needsReply) overview.needsReply++
      if (indicators.priority === 'high') overview.highPriority++
      if (indicators.problem) overview.problems++
    }
    // Include virtual Wazzup Label inbox after Core's SQL-scoped native filtering.
    // Applying attention here only to the virtual archive is safe: all native rows were
    // filtered before LIMIT inside the DB store.
    const virtual = (label?.conversations ?? []).filter((chat) => {
      if (query.status && chat.status !== query.status) return false
      if (query.contactId && chat.contactId !== query.contactId) return false
      if (query.dealId && chat.dealId !== query.dealId) return false
      if (query.channelId && chat.channelId !== query.channelId) return false
      if (query.search) {
        const needle = query.search.toLocaleLowerCase()
        const alias = presentation.get(chat.id)?.displayName
        if (
          ![chat.title, alias, chat.phone, chat.lastMessagePreview, chat.channelName].some(
            (value) => value?.toLocaleLowerCase().includes(needle),
          )
        )
          return false
      }
      if (query.assigneeUserId !== undefined && query.assigneeUserId !== null) return false
      if (query.attention) {
        const indicators = attentionFor(chat)
        if (query.attention === 'new' && !indicators.new) return false
        if (query.attention === 'reply' && !indicators.needsReply) return false
        if (query.attention === 'high' && indicators.priority !== 'high') return false
        if (query.attention === 'problems' && !indicators.problem) return false
      }
      return true
    })
    const rows = [...conversations.map((item) => conversationDto(item, channels)), ...virtual]
      .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt))
      .filter((item) => isHidden(item, presentation.get(item.id)) === (visibility === 'hidden'))
      .slice(0, limit)
      .map((item) => ({
        ...withView(item, presentation.get(item.id)),
        attention: attentionFor(item),
      }))
    c.header('Cache-Control', 'private, no-store')
    return c.json({
      conversations: rows,
      unread,
      channels: channels.size + (label?.channels.length ?? 0),
      overview,
      attentionSlaMinutes: INBOX_REPLY_SLA_MINUTES,
    })
  })

  const loadConversation = async (workspaceId: string, id: string) => {
    const conversation = await deps.inbox.getConversation(workspaceId, id)
    if (!conversation) throw notFound()
    return conversation
  }

  app.get(`${base}/conversations/:conversationId`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    const conversationId = c.req.param('conversationId')
    const before = c.req.query('before')?.trim()
    if (before && !Number.isFinite(Date.parse(before))) throw invalid({ before: 'INVALID' })
    if (conversationId.startsWith('wlchat_') && deps.wazzupLabel) {
      const snapshot = await deps.wazzupLabel.read(workspaceId)
      const chat = snapshot.conversations.find((item) => item.id === conversationId)
      if (!chat) throw notFound()
      const all = snapshot.messages.get(chat.id) ?? []
      c.header('Cache-Control', 'private, no-store')
      const recipient = snapshot.recipients?.get(chat.id)
      const canReply = Boolean(
        recipient &&
        deps.labelMessaging &&
        (await deps.labelMessaging.canSend(workspaceId, recipient)),
      )
      return c.json({
        conversation: withView(
          { ...chat, readOnly: !canReply },
          await deps.inbox.getConversationView(workspaceId, chat.id),
        ),
        messages: all.filter((item) => !before || item.sentAt < before).slice(-100),
      })
    }
    const conversation = await loadConversation(workspaceId, conversationId)
    const messages = await deps.inbox.listMessages(workspaceId, conversation.id, {
      limit: 100,
      ...(before ? { before } : {}),
    })
    return c.json({
      conversation: withView(
        conversationDto(conversation, await channelMap(workspaceId)),
        await deps.inbox.getConversationView(workspaceId, conversation.id),
      ),
      messages: messages.map(messageDto),
    })
  })

  app.post(`${base}/conversations/:conversationId/read`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    if (c.req.param('conversationId').startsWith('wlchat_') && deps.wazzupLabel) {
      const snapshot = await deps.wazzupLabel.read(workspaceId)
      if (!snapshot.messages.has(c.req.param('conversationId'))) throw notFound()
      // Label read projections do not synthesize false unread counters or
      // mutate Wazzup's encrypted archive.
      return c.json({ ok: true })
    }
    const conversation = await loadConversation(workspaceId, c.req.param('conversationId'))
    await deps.inbox.updateConversation(workspaceId, conversation.id, { unreadCount: 0 })
    return c.json({ ok: true })
  })

  app.patch(`${base}/conversations/:conversationId`, async (c) => {
    const { workspaceId, repo } = await access(c, 'crm.write')
    const id = c.req.param('conversationId')
    const body = await jsonObject(c)
    const match = await confirmedConversation(workspaceId, id)
    // Preserve the legacy 409 for unsupported Wazzup Label mutations.
    // Presentation-only fields are the explicitly allowed exception.
    if (match.virtual && Object.keys(body).some((key) => key !== 'displayName' && key !== 'hidden'))
      throw new HttpError(409, 'INBOX_LABEL_READ_ONLY', 'errors.conflict')
    const known = new Set([
      'status',
      'assigneeUserId',
      'contactId',
      'dealId',
      'displayName',
      'hidden',
    ])
    if (Object.keys(body).some((key) => !known.has(key)) || !Object.keys(body).length)
      throw invalid({ conversation: 'INVALID_FIELDS' })
    const presentationPatch: { displayName?: string | null; hiddenAt?: string | null } = {}
    if ('displayName' in body) {
      const value = body['displayName']
      if (
        value !== null &&
        (typeof value !== 'string' ||
          value.trim().length < 1 ||
          value.trim().length > 100 ||
          /[\\x00-\\x1f\\x7f]/.test(value))
      )
        throw invalid({ displayName: 'INVALID' })
      presentationPatch.displayName = value === null ? null : (value as string).trim()
    }
    if ('hidden' in body) {
      if (typeof body['hidden'] !== 'boolean') throw invalid({ hidden: 'INVALID' })
      presentationPatch.hiddenAt = body['hidden'] ? now().toISOString() : null
    }
    if (match.virtual) {
      await deps.inbox.setConversationView(workspaceId, id, presentationPatch, now().toISOString())
      deps.live?.publish(workspaceId, { type: 'inbox', conversationId: id })
      return c.json({
        conversation: withView(match.chat, await deps.inbox.getConversationView(workspaceId, id)),
      })
    }
    const conversation = match.chat
    const patch: Partial<
      Pick<InboxConversation, 'status' | 'assigneeUserId' | 'contactId' | 'dealId'>
    > = {}
    if ('status' in body) {
      if (body['status'] !== 'open' && body['status'] !== 'closed')
        throw invalid({ status: 'INVALID' })
      patch.status = body['status']
    }
    if ('assigneeUserId' in body) {
      const value = body['assigneeUserId']
      if (value !== null) {
        const members = await repo.listTeamMemberships()
        if (
          typeof value !== 'string' ||
          !members.some((item) => item.userId === value && item.status === 'active')
        )
          throw invalid({ assigneeUserId: 'NOT_A_MEMBER' })
      }
      patch.assigneeUserId = value as string | null
    }
    for (const [field, type] of [
      ['contactId', 'contact'],
      ['dealId', 'deal'],
    ] as const) {
      if (!(field in body)) continue
      const value = body[field]
      if (value !== null) {
        const found =
          typeof value === 'string' && deps.crm
            ? await deps.crm.store.getRecord(workspaceId, type, value)
            : null
        if (!found || found.deletedAt) throw invalid({ [field]: 'NOT_FOUND' })
      }
      patch[field] = value as string | null
    }
    await deps.inbox.updateConversation(workspaceId, conversation.id, {
      ...patch,
      ...(body['hidden'] === true ? { unreadCount: 0 } : {}),
      updatedAt: now().toISOString(),
    })
    if (Object.keys(presentationPatch).length)
      await deps.inbox.setConversationView(workspaceId, id, presentationPatch, now().toISOString())
    deps.live?.publish(workspaceId, { type: 'inbox', conversationId: id })
    return c.json({
      conversation: withView(
        conversationDto({ ...conversation, ...patch }, await channelMap(workspaceId)),
        await deps.inbox.getConversationView(workspaceId, id),
      ),
    })
  })

  // Delete means remove from the Inbox list, not erase immutable provider history.
  // The manager can restore it from visibility=hidden. New inbound data resurfaces the chat.
  app.delete(`${base}/conversations/:conversationId`, async (c) => {
    const { workspaceId } = await access(c, 'crm.write')
    const id = c.req.param('conversationId')
    const found = await confirmedConversation(workspaceId, id)
    await deps.inbox.setConversationView(
      workspaceId,
      id,
      { hiddenAt: now().toISOString() },
      now().toISOString(),
    )
    if (!found.virtual) await deps.inbox.updateConversation(workspaceId, id, { unreadCount: 0 })
    deps.live?.publish(workspaceId, { type: 'inbox', conversationId: id })
    return c.json({ ok: true, hidden: true })
  })

  app.post(`${base}/conversations/:conversationId/messages`, async (c) => {
    const { workspaceId, userId } = await access(c, 'crm.write')
    if (c.req.param('conversationId').startsWith('wlchat_') && deps.wazzupLabel) {
      const snapshot = await deps.wazzupLabel.read(workspaceId)
      const id = c.req.param('conversationId')
      if (!snapshot.messages.has(id)) throw notFound()
      const body = await jsonObject(c)
      const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
      // One file or text, never both (Wazzup Label checklist 16, 23).
      const file =
        body['file'] === undefined ? undefined : WazzupLabelOutboundFiles.check(body['file'])
      if (file === null) throw invalid({ file: 'INVALID' })
      if (file && text) throw invalid({ text: 'NOT_WITH_FILE' })
      if (!file && (!text || text.length > TEXT_MAX))
        throw invalid({ text: text ? 'TOO_LONG' : 'REQUIRED' })
      // A quote names a message of this chat by its opaque ID; the provider ID stays here.
      const quoted = body['quotedMessageId']
      let quotedMessageId: string | undefined
      if (quoted !== undefined) {
        const inChat =
          typeof quoted === 'string' &&
          (snapshot.messages.get(id) ?? []).some((message) => message.id === quoted)
        quotedMessageId = inChat ? snapshot.messageIds?.get(quoted as string) : undefined
        if (!quotedMessageId) throw invalid({ quotedMessageId: 'INVALID' })
      }
      const recipient = snapshot.recipients?.get(id)
      if (!recipient || !deps.labelMessaging)
        throw new HttpError(409, 'INBOX_LABEL_SEND_UNAVAILABLE', 'errors.conflict')
      if (!labelSendLimiter.allow(workspaceId + ':' + userId))
        throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
      // Browser supplies a stable UUID for retry. Wazzup deduplicates
      // ext_message_id for 24 hours; a lost HTTP response must not double-send.
      const clientMessageId = body['clientMessageId']
      if (
        typeof clientMessageId !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(clientMessageId)
      )
        throw invalid({ clientMessageId: 'INVALID' })
      let requestId: string
      try {
        // Full tenant/source/channel/recipient validation + active provider
        // channel are enforced again at send, not trusted from the UI.
        const contentUri =
          file && deps.labelFiles
            ? await deps.labelFiles.put(await deps.store.forWorkspace(workspaceId), file)
            : undefined
        if (file && !contentUri)
          throw new HttpError(409, 'INBOX_LABEL_SEND_UNAVAILABLE', 'errors.conflict')
        requestId = await deps.labelMessaging.send(
          workspaceId,
          recipient,
          file ? '' : text,
          clientMessageId,
          {
            ...(contentUri ? { contentUri } : {}),
            ...(quotedMessageId ? { quotedMessageId } : {}),
          },
        )
      } catch (error) {
        if (error instanceof WazzupLabelMessagingError)
          throw new HttpError(
            error.reason === 'provider' ? 502 : 409,
            'INBOX_LABEL_SEND_UNAVAILABLE',
            'errors.conflict',
          )
        throw error
      }
      // Wazzup's request_id acknowledges an accepted job, never delivery.
      // A real outgoing bubble appears only after verified message.add webhook.
      return c.json({ queued: true, requestId }, 202)
    }
    const conversation = await loadConversation(workspaceId, c.req.param('conversationId'))
    const body = await jsonObject(c)
    const text = typeof body['text'] === 'string' ? body['text'].trim() : ''
    if (!text || text.length > TEXT_MAX) throw invalid({ text: text ? 'TOO_LONG' : 'REQUIRED' })
    const channel = await deps.inbox.getChannel(conversation.channelId)
    if (!channel || channel.workspaceId !== workspaceId || !isInboxProvider(channel.provider))
      throw new HttpError(409, 'INBOX_CHANNEL_REMOVED', 'errors.conflict')
    // An optional Idempotency-Key makes a retried send deliver once: the first result is stored
    // under (sender, conversation, key) and returned again; another text under the same key is
    // refused. Concurrent duplicates in this process share the one send in flight.
    const key = c.req.header('idempotency-key')?.trim()
    if (key === undefined || key === '') {
      const message = await sendOut(channel, conversation, text, { userId, name: null })
      return c.json({ message: messageDto(message) }, 201)
    }
    if (!IDEMPOTENCY_KEY.test(key)) throw invalid({ 'idempotency-key': 'INVALID' })
    const docId = createHash('sha256')
      .update(`${userId}\u0000${conversation.id}\u0000${key}`)
      .digest('hex')
    const textHash = createHash('sha256').update(text).digest('hex')
    const replay = (fingerprint: string, result: Record<string, unknown>) => {
      if (fingerprint !== textHash)
        throw new HttpError(422, 'IDEMPOTENCY_KEY_REUSED', 'errors.validation')
      return c.json({ message: result['message'], replayed: true }, 201)
    }
    // One claim row per (workspace, key) in the shared store: a duplicate on any instance
    // waits for the first send's outcome instead of sending again.
    const claimFor = () => {
      const at = now()
      return idempotency.claim({
        workspaceId,
        key: `inbox_send:${docId}`,
        fingerprint: textHash,
        now: at.toISOString(),
        pendingUntil: new Date(at.getTime() + SEND_PENDING_MS).toISOString(),
      })
    }
    let claim = await claimFor()
    for (let waited = 0; claim.state === 'pending' && waited < SEND_WAIT_MS;) {
      if (claim.fingerprint && claim.fingerprint !== textHash)
        throw new HttpError(422, 'IDEMPOTENCY_KEY_REUSED', 'errors.validation')
      await new Promise((resolve) => setTimeout(resolve, SEND_POLL_MS))
      waited += SEND_POLL_MS
      claim = await claimFor()
    }
    if (claim.state === 'done') return replay(claim.fingerprint, claim.result)
    if (claim.state === 'pending')
      throw new HttpError(409, 'IDEMPOTENCY_IN_PROGRESS', 'errors.conflict')
    let message: InboxMessage
    try {
      message = await sendOut(channel, conversation, text, { userId, name: null })
    } catch (error) {
      await idempotency.release(workspaceId, `inbox_send:${docId}`)
      throw error
    }
    const result = { message: messageDto(message) }
    await idempotency.complete({
      workspaceId,
      key: `inbox_send:${docId}`,
      result,
      expiresAt: new Date(now().getTime() + SEND_KEEP_MS).toISOString(),
    })
    return c.json(result, 201)
  })

  // The chat bot: greeting, out-of-hours reply and keyword answers for every connected chat.
  app.get(`${base}/bot`, async (c) => {
    const { workspaceId } = await access(c, 'crm.read')
    return c.json({ bot: storedBotSettings(await deps.inbox.getBotSettings(workspaceId)) })
  })

  app.put(`${base}/bot`, async (c) => {
    const { workspaceId } = await access(c, 'crm.settings')
    let settings: BotSettings
    try {
      settings = parseBotSettings(await jsonObject(c))
    } catch (error) {
      if (error instanceof BotSettingsError) throw invalid(error.fields)
      throw error
    }
    await deps.inbox.saveBotSettings(workspaceId, settings, now().toISOString())
    return c.json({ bot: settings })
  })

  /** A broadcast to one client: into their newest chat on one of `transports`. */
  const sendToContact: MessengerSend = async ({
    workspaceId,
    contactId,
    transports,
    text,
    userId,
  }) => {
    const chats = (await deps.inbox.listConversations(workspaceId, { contactId, limit: 20 }))
      .filter((item) => transports.includes(item.transport))
      .sort((left, right) => right.lastMessageAt.localeCompare(left.lastMessageAt))
    for (const chat of chats) {
      const channel = await deps.inbox.getChannel(chat.channelId)
      if (!channel || channel.workspaceId !== workspaceId || !isInboxProvider(channel.provider))
        continue
      const message = await sendOut(channel, chat, text, { userId, name: null })
      const address = chat.username ? `@${chat.username}` : (chat.phone ?? chat.title)
      return message.status === 'failed'
        ? {
            state: 'failed',
            conversationId: chat.id,
            address,
            error: message.error ?? 'SEND_FAILED',
          }
        : { state: 'sent', conversationId: chat.id, address }
    }
    return { state: 'no_chat' }
  }

  return { ingest, sendToContact }
}
