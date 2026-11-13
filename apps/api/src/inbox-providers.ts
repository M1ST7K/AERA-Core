/**
 * Messenger adapters for the shared inbox. Each adapter checks a token, points the provider's
 * webhook at AERA, turns provider payloads into one normalized shape and sends a text reply.
 * Network failures after a request may have reached the provider are reported as `unknown` so a
 * caller never blindly resends a message to a customer.
 */

export const INBOX_PROVIDERS = [
  'telegram_bot',
  'max_bot',
  'wazzup',
  'site_chat',
  'vk_group',
  'instagram',
  'facebook',
] as const
export type InboxProviderKey = (typeof INBOX_PROVIDERS)[number]

export const isInboxProvider = (value: unknown): value is InboxProviderKey =>
  typeof value === 'string' && (INBOX_PROVIDERS as readonly string[]).includes(value)

export type InboxInbound = {
  /** Wazzup: the connected phone/account id. Bots: empty string. */
  externalChannelId: string
  externalChatId: string
  transport: string
  externalMessageId: string
  text: string
  attachments: Array<{ kind: string; name: string | null; url: string | null }>
  fromName: string | null
  phone: string | null
  username: string | null
  sentAt: string
  /** Sent from the provider's own app by an employee (not by a customer). */
  echo: boolean
}

export type InboxSendTarget = {
  externalChannelId: string
  externalChatId: string
  transport: string
}

export type InboxSendResult =
  | { state: 'sent'; externalMessageId: string | null }
  | { state: 'failed'; error: string }
  | { state: 'unknown'; error: string }

export type InboxAccount = {
  externalId: string | null
  name: string
  /** Non-secret provider details kept sealed with the token (VK confirmation code, page id). */
  extra?: Record<string, string>
}

export type InboxWebhookTarget = {
  url: string
  secret: string
  /** The provider account id from `verify` (VK community id, Facebook page id). */
  accountId?: string | null
}

export interface InboxAdapter {
  verify(token: string): Promise<InboxAccount>
  connectWebhook(token: string, target: InboxWebhookTarget): Promise<void>
  disconnectWebhook(token: string, target: InboxWebhookTarget): Promise<void>
  parse(body: unknown, now: string): InboxInbound[]
  send(token: string, to: InboxSendTarget, text: string): Promise<InboxSendResult>
}

export class InboxProviderError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

type Fetch = typeof fetch

const TIMEOUT = 10_000
const TEXT_LIMIT = 4000

const str = (value: unknown, max = 200): string | null =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null

const idOf = (value: unknown): string | null => {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value)
  if (typeof value === 'string' && /^[A-Za-z0-9_.:@+-]{1,128}$/.test(value)) return value
  return null
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const isoFromSeconds = (value: unknown, fallback: string): string =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(value * 1000).toISOString()
    : fallback

const isoFromMillis = (value: unknown, fallback: string): string =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(value).toISOString()
    : fallback

const isoFromString = (value: unknown, fallback: string): string => {
  if (typeof value !== 'string') return fallback
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : fallback
}

const phoneFromDigits = (value: string | null): string | null =>
  value && /^\d{6,15}$/.test(value) ? `+${value}` : null

async function call(
  doFetch: Fetch,
  url: string | URL,
  init: RequestInit,
): Promise<{ status: number; body: unknown } | { status: 0; body: null }> {
  try {
    const response = await doFetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) })
    const body = (await response.json().catch(() => null)) as unknown
    return { status: response.status, body }
  } catch {
    return { status: 0, body: null }
  }
}

function sendOutcome(status: number, id: string | null): InboxSendResult {
  if (status === 0) return { state: 'unknown', error: 'NETWORK_OUTCOME_UNKNOWN' }
  if (status >= 200 && status < 300) return { state: 'sent', externalMessageId: id }
  if (status >= 500) return { state: 'unknown', error: `HTTP_${status}` }
  if (status === 429) return { state: 'failed', error: 'RATE_LIMITED' }
  return { state: 'failed', error: `HTTP_${status}` }
}

// ---------------------------------------------------------------------------------------------
// Telegram bot (the workspace's own bot from @BotFather)

const TELEGRAM_TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/

export class TelegramInboxAdapter implements InboxAdapter {
  constructor(private readonly doFetch: Fetch = globalThis.fetch.bind(globalThis)) {}

  private url(token: string, method: string) {
    if (!TELEGRAM_TOKEN.test(token)) throw new InboxProviderError('TOKEN_INVALID')
    return `https://api.telegram.org/bot${token}/${method}`
  }

  async verify(token: string): Promise<InboxAccount> {
    const result = await call(this.doFetch, this.url(token, 'getMe'), { method: 'GET' })
    const body = record(result.body)
    const me = record(body?.['result'])
    if (result.status === 0) throw new InboxProviderError('PROVIDER_UNAVAILABLE')
    if (!body?.['ok'] || !me) throw new InboxProviderError('TOKEN_REJECTED')
    const username = str(me['username'], 64)
    return {
      externalId: idOf(me['id']),
      name: username ? `@${username}` : (str(me['first_name']) ?? 'Telegram'),
    }
  }

  async connectWebhook(token: string, target: InboxWebhookTarget): Promise<void> {
    const result = await call(this.doFetch, this.url(token, 'setWebhook'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: target.url,
        secret_token: target.secret,
        allowed_updates: ['message'],
        drop_pending_updates: false,
      }),
    })
    if (!record(result.body)?.['ok']) throw new InboxProviderError('WEBHOOK_SETUP_FAILED')
  }

  async disconnectWebhook(token: string): Promise<void> {
    await call(this.doFetch, this.url(token, 'deleteWebhook'), { method: 'POST' })
  }

  parse(body: unknown, now: string): InboxInbound[] {
    const message = record(record(body)?.['message'])
    const chat = record(message?.['chat'])
    const from = record(message?.['from'])
    if (!message || !chat || chat['type'] !== 'private' || from?.['is_bot'] === true) return []
    const chatId = idOf(chat['id'])
    const messageId = idOf(message['message_id'])
    if (!chatId || !messageId) return []
    const attachments: InboxInbound['attachments'] = []
    if (Array.isArray(message['photo'])) attachments.push({ kind: 'image', name: null, url: null })
    const document = record(message['document'])
    if (document)
      attachments.push({ kind: 'file', name: str(document['file_name'], 120), url: null })
    if (record(message['voice']) || record(message['audio']))
      attachments.push({ kind: 'audio', name: null, url: null })
    if (record(message['video']) || record(message['video_note']))
      attachments.push({ kind: 'video', name: null, url: null })
    if (record(message['sticker'])) attachments.push({ kind: 'sticker', name: null, url: null })
    const contact = record(message['contact'])
    const text = str(message['text'], TEXT_LIMIT) ?? str(message['caption'], TEXT_LIMIT) ?? ''
    if (!text && attachments.length === 0 && !contact) return []
    const name = [str(from?.['first_name'], 100), str(from?.['last_name'], 100)]
      .filter(Boolean)
      .join(' ')
    const sharedPhone = str(contact?.['phone_number'], 32)
    return [
      {
        externalChannelId: '',
        externalChatId: chatId,
        transport: 'telegram',
        externalMessageId: messageId,
        text: text || (sharedPhone ? sharedPhone : ''),
        attachments,
        fromName: name || null,
        phone: sharedPhone
          ? sharedPhone.startsWith('+')
            ? sharedPhone
            : `+${sharedPhone.replace(/\D/g, '')}`
          : null,
        username: str(from?.['username'], 64),
        sentAt: isoFromSeconds(message['date'], now),
        echo: false,
      },
    ]
  }

  async send(token: string, to: InboxSendTarget, text: string): Promise<InboxSendResult> {
    const result = await call(this.doFetch, this.url(token, 'sendMessage'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: to.externalChatId, text }),
    })
    const body = record(result.body)
    if (result.status === 403) return { state: 'failed', error: 'BLOCKED_BY_USER' }
    return sendOutcome(result.status, idOf(record(body?.['result'])?.['message_id']))
  }
}

// ---------------------------------------------------------------------------------------------
// MAX bot (business.max.ru)

const MAX_API = 'https://platform-api2.max.ru'

export class MaxInboxAdapter implements InboxAdapter {
  constructor(private readonly doFetch: Fetch = globalThis.fetch.bind(globalThis)) {}

  private headers(token: string) {
    if (!/^[A-Za-z0-9_.:-]{16,256}$/.test(token)) throw new InboxProviderError('TOKEN_INVALID')
    return { Authorization: token, 'content-type': 'application/json' }
  }

  async verify(token: string): Promise<InboxAccount> {
    const result = await call(this.doFetch, `${MAX_API}/me`, {
      method: 'GET',
      headers: this.headers(token),
    })
    if (result.status === 0) throw new InboxProviderError('PROVIDER_UNAVAILABLE')
    const me = record(result.body)
    if (result.status !== 200 || !me) throw new InboxProviderError('TOKEN_REJECTED')
    const username = str(me['username'], 64)
    return {
      externalId: idOf(me['user_id']),
      name: username ? `@${username}` : (str(me['name']) ?? 'MAX'),
    }
  }

  async connectWebhook(token: string, target: InboxWebhookTarget): Promise<void> {
    const result = await call(this.doFetch, `${MAX_API}/subscriptions`, {
      method: 'POST',
      headers: this.headers(token),
      body: JSON.stringify({
        url: target.url,
        update_types: ['message_created'],
        secret: target.secret,
      }),
    })
    if (record(result.body)?.['success'] !== true)
      throw new InboxProviderError('WEBHOOK_SETUP_FAILED')
  }

  async disconnectWebhook(token: string, target: InboxWebhookTarget): Promise<void> {
    const url = new URL(`${MAX_API}/subscriptions`)
    url.searchParams.set('url', target.url)
    await call(this.doFetch, url, { method: 'DELETE', headers: this.headers(token) })
  }

  parse(body: unknown, now: string): InboxInbound[] {
    const update = record(body)
    if (update?.['update_type'] !== 'message_created') return []
    const message = record(update['message'])
    const sender = record(message?.['sender'])
    const recipient = record(message?.['recipient'])
    const content = record(message?.['body'])
    if (!message || !content || sender?.['is_bot'] === true) return []
    if (recipient?.['chat_type'] && recipient['chat_type'] !== 'dialog') return []
    const chatId = idOf(recipient?.['chat_id'])
    const messageId = idOf(content['mid'])
    if (!chatId || !messageId) return []
    const attachments: InboxInbound['attachments'] = []
    if (Array.isArray(content['attachments']))
      for (const raw of content['attachments'].slice(0, 10)) {
        const item = record(raw)
        const type = str(item?.['type'], 20)
        if (!type || type === 'inline_keyboard') continue
        const payload = record(item?.['payload'])
        attachments.push({
          kind: type === 'image' ? 'image' : type,
          name: str(item?.['filename'], 120),
          url: typeof payload?.['url'] === 'string' ? payload['url'].slice(0, 1000) : null,
        })
      }
    const text = str(content['text'], TEXT_LIMIT) ?? ''
    if (!text && attachments.length === 0) return []
    return [
      {
        externalChannelId: '',
        externalChatId: chatId,
        transport: 'max',
        externalMessageId: messageId,
        text,
        attachments,
        fromName: str(sender?.['name'], 200) ?? str(sender?.['first_name'], 100),
        phone: null,
        username: str(sender?.['username'], 64),
        sentAt: isoFromMillis(message['timestamp'] ?? update['timestamp'], now),
        echo: false,
      },
    ]
  }

  async send(token: string, to: InboxSendTarget, text: string): Promise<InboxSendResult> {
    const url = new URL(`${MAX_API}/messages`)
    url.searchParams.set('chat_id', to.externalChatId)
    const result = await call(this.doFetch, url, {
      method: 'POST',
      headers: this.headers(token),
      body: JSON.stringify({ text }),
    })
    const mid = record(record(record(result.body)?.['message'])?.['body'])?.['mid']
    return sendOutcome(result.status, idOf(mid))
  }
}

// ---------------------------------------------------------------------------------------------
// Wazzup: WhatsApp, Instagram, Telegram personal, VK, Avito through one API key

const WAZZUP_API = 'https://api.wazzup24.com/v3'
const WAZZUP_TRANSPORTS = new Set([
  'whatsapp',
  'instagram',
  'telegram',
  'vk',
  'avito',
  'wapi',
  'tgapi',
])

export class WazzupInboxAdapter implements InboxAdapter {
  constructor(private readonly doFetch: Fetch = globalThis.fetch.bind(globalThis)) {}

  private headers(token: string) {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) throw new InboxProviderError('TOKEN_INVALID')
    return { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }
  }

  async verify(token: string): Promise<InboxAccount> {
    const result = await call(this.doFetch, `${WAZZUP_API}/channels`, {
      method: 'GET',
      headers: this.headers(token),
    })
    if (result.status === 0) throw new InboxProviderError('PROVIDER_UNAVAILABLE')
    if (result.status !== 200 || !Array.isArray(result.body))
      throw new InboxProviderError('TOKEN_REJECTED')
    const channels = result.body
      .map(record)
      .filter((item): item is Record<string, unknown> => item !== null)
    const kinds = [...new Set(channels.map((item) => str(item['transport'], 20)).filter(Boolean))]
    return { externalId: null, name: kinds.length ? `Wazzup: ${kinds.join(', ')}` : 'Wazzup' }
  }

  async connectWebhook(token: string, target: InboxWebhookTarget): Promise<void> {
    const result = await call(this.doFetch, `${WAZZUP_API}/webhooks`, {
      method: 'PATCH',
      headers: this.headers(token),
      body: JSON.stringify({
        webhooksUri: target.url,
        subscriptions: { messagesAndStatuses: true, contactsAndDealsCreation: false },
      }),
    })
    if (result.status < 200 || result.status >= 300)
      throw new InboxProviderError('WEBHOOK_SETUP_FAILED')
  }

  async disconnectWebhook(): Promise<void> {
    // Wazzup keeps one webhook per account; removing the channel makes AERA answer 404 to it.
  }

  parse(body: unknown, now: string): InboxInbound[] {
    const messages = record(body)?.['messages']
    if (!Array.isArray(messages)) return []
    const out: InboxInbound[] = []
    for (const raw of messages.slice(0, 100)) {
      const item = record(raw)
      if (!item) continue
      const transport = str(item['chatType'], 20)
      const channelId = idOf(item['channelId'])
      const chatId = idOf(item['chatId'])
      const messageId = idOf(item['messageId'])
      if (!transport || !WAZZUP_TRANSPORTS.has(transport) || !channelId || !chatId || !messageId)
        continue
      if (item['status'] === 'error' && item['isEcho'] !== true) continue
      const type = str(item['type'], 20) ?? 'text'
      const contact = record(item['contact'])
      const attachments: InboxInbound['attachments'] =
        type === 'text'
          ? []
          : [
              {
                kind: type,
                name: null,
                url:
                  typeof item['contentUri'] === 'string' ? item['contentUri'].slice(0, 1000) : null,
              },
            ]
      const text = str(item['text'], TEXT_LIMIT) ?? ''
      if (!text && attachments.length === 0) continue
      out.push({
        externalChannelId: channelId,
        externalChatId: chatId,
        // Raw chatType: Wazzup needs it back verbatim to send a reply.
        transport,
        externalMessageId: messageId,
        text,
        attachments,
        fromName: str(contact?.['name'], 200),
        phone:
          str(contact?.['phone'], 32) ??
          (transport === 'whatsapp' || transport === 'wapi' ? phoneFromDigits(chatId) : null),
        username: str(contact?.['username'], 64),
        sentAt: isoFromString(item['dateTime'], now),
        echo: item['isEcho'] === true,
      })
    }
    return out
  }

  async send(token: string, to: InboxSendTarget, text: string): Promise<InboxSendResult> {
    const result = await call(this.doFetch, `${WAZZUP_API}/message`, {
      method: 'POST',
      headers: this.headers(token),
      body: JSON.stringify({
        channelId: to.externalChannelId,
        chatType: to.transport,
        chatId: to.externalChatId,
        text,
      }),
    })
    return sendOutcome(result.status, idOf(record(result.body)?.['messageId']))
  }
}

/**
 * Chat on the client's own website. There is no outside provider: visitors post through AERA's
 * public chat routes and read replies from the same store, so sending only records the reply.
 */
export class SiteChatInboxAdapter implements InboxAdapter {
  async verify(): Promise<InboxAccount> {
    return { externalId: null, name: 'Чат на сайте' }
  }
  async connectWebhook() {}
  async disconnectWebhook() {}
  parse(): InboxInbound[] {
    return []
  }
  async send(): Promise<InboxSendResult> {
    return { state: 'sent', externalMessageId: null }
  }
}

// ---------------------------------------------------------------------------------------------
// VK community messages (Callback API) with the community's own access token

const VK_API = 'https://api.vk.com/method'
const VK_VERSION = '5.199'
const VK_TOKEN = /^vk1\.a\.[A-Za-z0-9_-]{40,400}$|^[A-Za-z0-9_-]{80,300}$/

type VkResult = { status: number; ok: unknown; errorCode: number | null }

export class VkGroupInboxAdapter implements InboxAdapter {
  constructor(private readonly doFetch: Fetch = globalThis.fetch.bind(globalThis)) {}

  private async method(
    token: string,
    name: string,
    params: Record<string, string>,
  ): Promise<VkResult> {
    if (!VK_TOKEN.test(token)) throw new InboxProviderError('TOKEN_INVALID')
    const form = new URLSearchParams({ ...params, v: VK_VERSION })
    const result = await call(this.doFetch, `${VK_API}/${name}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    })
    const body = record(result.body)
    const error = record(body?.['error'])
    const code = typeof error?.['error_code'] === 'number' ? error['error_code'] : null
    return { status: result.status, ok: error ? null : body?.['response'], errorCode: code }
  }

  async verify(token: string): Promise<InboxAccount> {
    const me = await this.method(token, 'groups.getById', {})
    if (me.status === 0) throw new InboxProviderError('PROVIDER_UNAVAILABLE')
    const response = record(me.ok)
    const groups = Array.isArray(response?.['groups'])
      ? response['groups']
      : Array.isArray(me.ok)
        ? me.ok
        : []
    const group = record(groups[0])
    const id = idOf(group?.['id'])
    if (!group || !id) throw new InboxProviderError('TOKEN_REJECTED')
    const code = await this.method(token, 'groups.getCallbackConfirmationCode', { group_id: id })
    const confirmation = str(record(code.ok)?.['code'], 64)
    // Without «Управление сообществом» VK does not give the code: the token is too narrow.
    if (!confirmation) throw new InboxProviderError('TOKEN_SCOPE')
    return {
      externalId: id,
      name: str(group['name'], 80) ?? 'ВКонтакте',
      extra: { confirmation },
    }
  }

  async connectWebhook(token: string, target: InboxWebhookTarget): Promise<void> {
    const groupId = target.accountId
    if (!groupId) throw new InboxProviderError('WEBHOOK_SETUP_FAILED')
    const added = await this.method(token, 'groups.addCallbackServer', {
      group_id: groupId,
      url: target.url,
      title: 'AERA',
      secret_key: target.secret.slice(0, 50),
    })
    const serverId = idOf(record(added.ok)?.['server_id'])
    if (!serverId) throw new InboxProviderError('WEBHOOK_SETUP_FAILED')
    const settings = await this.method(token, 'groups.setCallbackSettings', {
      group_id: groupId,
      server_id: serverId,
      api_version: VK_VERSION,
      message_new: '1',
      message_reply: '1',
    })
    if (settings.ok !== 1) throw new InboxProviderError('WEBHOOK_SETUP_FAILED')
    // Communities must allow messages; best effort, an owner may already have them on.
    await this.method(token, 'groups.setSettings', { group_id: groupId, messages: '1' })
  }

  async disconnectWebhook(token: string, target: InboxWebhookTarget): Promise<void> {
    const groupId = target.accountId
    if (!groupId) return
    const list = await this.method(token, 'groups.getCallbackServers', { group_id: groupId })
    const items = record(list.ok)?.['items']
    if (!Array.isArray(items)) return
    for (const raw of items) {
      const item = record(raw)
      const url = str(item?.['url'], 500)
      const id = idOf(item?.['id'])
      if (id && url && url.startsWith(target.url))
        await this.method(token, 'groups.deleteCallbackServer', {
          group_id: groupId,
          server_id: id,
        })
    }
  }

  parse(body: unknown, now: string): InboxInbound[] {
    const event = record(body)
    const type = event?.['type']
    if (type !== 'message_new' && type !== 'message_reply') return []
    const object = record(event?.['object'])
    // message_new wraps the message; message_reply is the message itself.
    const message = record(object?.['message']) ?? object
    if (!message) return []
    const peer = idOf(message['peer_id'])
    const messageId = idOf(message['id']) ?? idOf(message['conversation_message_id'])
    // Only one-to-one chats with people (peer ids below 2e9 are users).
    if (!peer || !messageId || Number(peer) <= 0 || Number(peer) >= 2_000_000_000) return []
    const attachments: InboxInbound['attachments'] = []
    if (Array.isArray(message['attachments']))
      for (const raw of message['attachments'].slice(0, 10)) {
        const kind = str(record(raw)?.['type'], 20)
        if (kind)
          attachments.push({ kind: kind === 'photo' ? 'image' : kind, name: null, url: null })
      }
    const text = str(message['text'], TEXT_LIMIT) ?? ''
    if (!text && attachments.length === 0) return []
    return [
      {
        externalChannelId: '',
        externalChatId: peer,
        transport: 'vk',
        externalMessageId: `vk_${messageId}`,
        text,
        attachments,
        fromName: null,
        phone: null,
        username: `id${peer}`,
        sentAt: isoFromSeconds(message['date'], now),
        echo: type === 'message_reply',
      },
    ]
  }

  async send(token: string, to: InboxSendTarget, text: string): Promise<InboxSendResult> {
    const result = await this.method(token, 'messages.send', {
      peer_id: to.externalChatId,
      random_id: String(Math.floor(Math.random() * 2_000_000_000)),
      message: text,
    })
    if (result.status === 0) return { state: 'unknown', error: 'NETWORK_OUTCOME_UNKNOWN' }
    if (result.errorCode === 5) return { state: 'failed', error: 'HTTP_401_TOKEN_REJECTED' }
    if (result.errorCode === 901) return { state: 'failed', error: 'BLOCKED_BY_USER' }
    if (result.errorCode === 6 || result.errorCode === 9)
      return { state: 'failed', error: 'RATE_LIMITED' }
    if (result.errorCode !== null) return { state: 'failed', error: `VK_${result.errorCode}` }
    const id = typeof result.ok === 'number' ? String(result.ok) : null
    return sendOutcome(result.status, id ? `vk_${id}` : null)
  }
}

// ---------------------------------------------------------------------------------------------
// Facebook Page and Instagram Direct through AERA's Meta app: one app-level webhook, the page
// access token per workspace. Instagram and Facebook belong to Meta, recognised as extremist and
// banned in Russia; the cabinet says so next to the buttons.

const META_API = 'https://graph.facebook.com/v21.0'

export class MetaInboxAdapter implements InboxAdapter {
  constructor(
    private readonly kind: 'facebook' | 'instagram',
    private readonly doFetch: Fetch = globalThis.fetch.bind(globalThis),
  ) {}

  private url(token: string, path: string, params: Record<string, string> = {}) {
    if (!/^[A-Za-z0-9_-]{40,600}$/.test(token)) throw new InboxProviderError('TOKEN_INVALID')
    const url = new URL(`${META_API}/${path}`)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    return url
  }

  private auth(token: string) {
    return { Authorization: `Bearer ${token}` }
  }

  async verify(token: string): Promise<InboxAccount> {
    const result = await call(
      this.doFetch,
      this.url(token, 'me', { fields: 'id,name,instagram_business_account{id,username}' }),
      { method: 'GET', headers: this.auth(token) },
    )
    if (result.status === 0) throw new InboxProviderError('PROVIDER_UNAVAILABLE')
    const page = record(result.body)
    const pageId = idOf(page?.['id'])
    if (result.status !== 200 || !page || !pageId) throw new InboxProviderError('TOKEN_REJECTED')
    if (this.kind === 'facebook')
      return { externalId: pageId, name: str(page['name'], 80) ?? 'Facebook', extra: { pageId } }
    const ig = record(page['instagram_business_account'])
    const igId = idOf(ig?.['id'])
    // A page token without a linked professional Instagram account cannot read Direct.
    if (!igId) throw new InboxProviderError('INSTAGRAM_NOT_LINKED')
    const username = str(ig?.['username'], 64)
    return { externalId: igId, name: username ? `@${username}` : 'Instagram', extra: { pageId } }
  }

  async connectWebhook(token: string): Promise<void> {
    const result = await call(
      this.doFetch,
      this.url(token, 'me/subscribed_apps', { subscribed_fields: 'messages,message_echoes' }),
      { method: 'POST', headers: this.auth(token) },
    )
    if (record(result.body)?.['success'] !== true)
      throw new InboxProviderError('WEBHOOK_SETUP_FAILED')
  }

  async disconnectWebhook(token: string): Promise<void> {
    // Another AERA channel (Instagram of the same page) may still need the subscription.
    void token
  }

  /** The `entry` items of one webhook POST for this kind; the route picks the channel by id. */
  parse(body: unknown, now: string): InboxInbound[] {
    const root = record(body)
    const object = this.kind === 'facebook' ? 'page' : 'instagram'
    if (root?.['object'] !== object || !Array.isArray(root['entry'])) return []
    const out: InboxInbound[] = []
    for (const rawEntry of root['entry'].slice(0, 50)) {
      const entry = record(rawEntry)
      const accountId = idOf(entry?.['id'])
      if (!entry || !accountId || !Array.isArray(entry['messaging'])) continue
      for (const raw of entry['messaging'].slice(0, 100)) {
        const event = record(raw)
        const message = record(event?.['message'])
        const sender = idOf(record(event?.['sender'])?.['id'])
        const recipient = idOf(record(event?.['recipient'])?.['id'])
        const mid = str(message?.['mid'], 300)
        if (!message || !sender || !recipient || !mid) continue
        const echo = message['is_echo'] === true || sender === accountId
        const attachments: InboxInbound['attachments'] = []
        if (Array.isArray(message['attachments']))
          for (const rawAttachment of message['attachments'].slice(0, 10)) {
            const attachment = record(rawAttachment)
            const kind = str(attachment?.['type'], 20) ?? 'file'
            const url = str(record(attachment?.['payload'])?.['url'], 1000)
            attachments.push({ kind, name: null, url })
          }
        const text = str(message['text'], TEXT_LIMIT) ?? ''
        if (!text && attachments.length === 0) continue
        out.push({
          externalChannelId: accountId,
          externalChatId: echo ? recipient : sender,
          transport: this.kind,
          externalMessageId: mid,
          text,
          attachments,
          fromName: null,
          phone: null,
          username: null,
          sentAt: isoFromMillis(event?.['timestamp'], now),
          echo,
        })
      }
    }
    return out
  }

  async send(token: string, to: InboxSendTarget, text: string): Promise<InboxSendResult> {
    const result = await call(this.doFetch, this.url(token, 'me/messages'), {
      method: 'POST',
      headers: { ...this.auth(token), 'content-type': 'application/json' },
      body: JSON.stringify({
        recipient: { id: to.externalChatId },
        messaging_type: 'RESPONSE',
        message: { text },
      }),
    })
    const error = record(record(result.body)?.['error'])
    // 10 / 2018278: outside Meta's 24-hour window, the client has to write first.
    if (error?.['code'] === 10 || error?.['error_subcode'] === 2018278)
      return { state: 'failed', error: 'OUTSIDE_24H_WINDOW' }
    if (error?.['code'] === 190) return { state: 'failed', error: 'HTTP_401_TOKEN_REJECTED' }
    return sendOutcome(result.status, str(record(result.body)?.['message_id'], 300))
  }
}

export function inboxAdapters(doFetch?: Fetch): Record<InboxProviderKey, InboxAdapter> {
  return {
    telegram_bot: new TelegramInboxAdapter(doFetch),
    max_bot: new MaxInboxAdapter(doFetch),
    wazzup: new WazzupInboxAdapter(doFetch),
    site_chat: new SiteChatInboxAdapter(),
    vk_group: new VkGroupInboxAdapter(doFetch),
    instagram: new MetaInboxAdapter('instagram', doFetch),
    facebook: new MetaInboxAdapter('facebook', doFetch),
  }
}
