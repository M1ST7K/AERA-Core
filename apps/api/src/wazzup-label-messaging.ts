import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { exchangeWazzupLabelTokens } from './wazzup-label-token-http'
import { wazzupLabelRefresh, type WazzupLabelConfig } from './wazzup-label-oauth'
import type { LabelInboxRecipient } from './wazzup-label-inbox'
import { WazzupLabelMessageStore } from './wazzup-label-messages'
import { WazzupLabelEventStore } from './wazzup-label-event-state'

/**
 * Customer OAuth v2 only. The legacy Wazzup API-key connector must never
 * send Label messages or fetch Label channels. Provider status is checked
 * against the exact encrypted inbound channel/recipient on every send.
 * No raw tokens, chat IDs or upstream bodies are exposed by errors.
 * https://wazzup24.com/help/api/channels/
 * https://wazzup24.com/help/api/messages/
 */
const API_ORIGIN = 'https://tech.wazzup24.com'
const MESSAGES_URL = `${API_ORIGIN}/v2/messages`
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27,40}$/i
const UUID_IN_PATH = /[0-9a-f]{8}-[0-9a-f-]{27,40}/gi
const MAX_BYTES = 64 * 1024
/** AERA user IDs are what Wazzup knows our people by. */
const USER_ID = /^[A-Za-z0-9_-]{1,128}$/
const CHAT_TYPE = /^[a-z]{2,20}$/
const CHAT_ID = /^[0-9A-Za-z_.:@-]{1,256}$/
const CONTENT_URI = /^https:\/\/[^\s]{1,2000}$/
const IFRAME_URL = /^https:\/\/(?:[a-z0-9-]+\.)*wazzup24\.(?:com|ru)\/[^\s]{0,2000}$/
const CHANNEL_TRANSPORTS = new Set([
  'whatsapp',
  'telegram',
  'viber',
  'instagram',
  'vk',
  'avito',
  'max',
  'tgapi',
  'wapi',
])
export type WazzupLabelRole = 'seller' | 'manager' | 'auditor'
const LABEL_ROLES = new Set<WazzupLabelRole>(['seller', 'manager', 'auditor'])

export type WazzupLabelUser = Readonly<{ id: string; name: string | null }>

/** A channel as the cabinet shows it; the QR image never travels in this shape. */
export type WazzupLabelChannel = Readonly<{
  id: string
  transport: string
  name: string | null
  /** Provider state, e.g. active, init, qr_idle, wait_for_password; null when not given. */
  status: string | null
}>

function channelPath(channelId: string): string {
  if (!UUID.test(channelId)) throw new WazzupLabelMessagingError('validation')
  return channelId
}

function channelOf(value: unknown): WazzupLabelChannel | null {
  const item =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  const id = item?.['channel_id'] ?? item?.['id']
  const transport = item?.['transport']
  const name = item?.['name']
  const status = item?.['status'] ?? item?.['state']
  if (
    typeof id !== 'string' ||
    !UUID.test(id) ||
    typeof transport !== 'string' ||
    !CHAT_TYPE.test(transport)
  )
    return null
  return {
    id,
    transport,
    name: typeof name === 'string' ? name.slice(0, 100) : null,
    status: typeof status === 'string' ? normalizeChannelStatus(status) : null,
  }
}

/** snake_case for every status the provider names (it also uses camelCase in places). */
export function normalizeChannelStatus(status: string): string | null {
  const snake = status.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase()
  return /^[a-z_]{2,40}$/.test(snake) ? snake : null
}

function failureFor(status: number): WazzupLabelFailure {
  if (status === 400 || status === 422) return 'validation'
  if (status === 401) return 'unavailable'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 429) return 'rate_limited'
  return 'provider'
}

/**
 * One structured line per provider call and webhook (checklist 41): the IDs that tie a request
 * to its webhook, never a token, phone, chat ID or message text.
 */
export function wazzupLabelLog(
  fields: Readonly<Record<string, string | number | null | undefined>>,
) {
  const safe = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
  process.stdout.write(`[wazzup-label] ${JSON.stringify(safe)}\n`)
}

export type LabelProviderChannel = Readonly<{
  id: string
  transport: string
  name: string
  active: boolean
}>

/**
 * Safe failure categories. 4xx answers are told apart so the cabinet can say what to fix
 * (checklist 39); no provider body, token or chat ID crosses this boundary.
 */
export type WazzupLabelFailure =
  | 'unavailable'
  | 'inactive'
  | 'provider'
  | 'validation'
  | 'forbidden'
  | 'not_found'
  | 'rate_limited'

export class WazzupLabelMessagingError extends Error {
  constructor(readonly reason: WazzupLabelFailure = 'unavailable') {
    super('WAZZUP_LABEL_MESSAGING_UNAVAILABLE')
    this.name = 'WazzupLabelMessagingError'
  }
}

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null

async function safeJson(response: Response): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? ''))
    throw new WazzupLabelMessagingError('provider')
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES))
    throw new WazzupLabelMessagingError('provider')
  if (!response.body) throw new WazzupLabelMessagingError('provider')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BYTES) throw new WazzupLabelMessagingError('provider')
      chunks.push(Buffer.from(value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  try {
    const json = record(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')))
    if (json) return json
  } catch {
    /* Do not echo upstream JSON, PII or credentials. */
  }
  throw new WazzupLabelMessagingError('provider')
}

export class WazzupLabelMessaging {
  private readonly messages: WazzupLabelMessageStore
  private readonly events: WazzupLabelEventStore

  constructor(
    private readonly runtime: IntegrationRuntime,
    private readonly config: WazzupLabelConfig,
    credentialsKeyBase64: string,
    private readonly transport: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.messages = new WazzupLabelMessageStore(credentialsKeyBase64)
    this.events = new WazzupLabelEventStore(credentialsKeyBase64)
  }

  private async auth(workspaceId: string, sourceId: string): Promise<string> {
    try {
      const repo = await this.runtime.store.forWorkspace(workspaceId)
      if (
        !(await repo.listConnections()).some(
          (source) =>
            source.id === sourceId &&
            source.workspaceId === workspaceId &&
            source.providerKey === 'wazzup_label' &&
            source.health.status !== 'disconnected',
        )
      )
        throw new WazzupLabelMessagingError()
      const stored = await repo.getCredential(sourceId)
      if (!stored || stored.providerKey !== 'wazzup_label') throw new WazzupLabelMessagingError()
      const ref = { workspaceId, connectionId: sourceId, providerKey: 'wazzup_label' }
      const credentials = await this.runtime.vault.get(repo, ref)
      const accessToken = credentials['accessToken']
      const expires = Date.parse(credentials['expiresAt'] ?? '')
      if (accessToken && Number.isFinite(expires) && expires > this.now().getTime() + 45_000)
        return accessToken
      return await repo.withCredentialLock('wazzup-label-refresh-' + sourceId, async () => {
        const fresh = await this.runtime.vault.get(repo, ref)
        const expiry = Date.parse(fresh['expiresAt'] ?? '')
        if (
          fresh['accessToken'] &&
          Number.isFinite(expiry) &&
          expiry > this.now().getTime() + 45_000
        )
          return fresh['accessToken']
        if (!fresh['refreshToken']) throw new WazzupLabelMessagingError()
        const tokens = await exchangeWazzupLabelTokens(
          wazzupLabelRefresh(this.config, fresh['refreshToken']),
          this.now(),
          this.transport,
        )
        await this.runtime.vault.put(
          repo,
          ref,
          {
            ...fresh,
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            expiresAt: tokens.expiresAt,
          },
          this.now().toISOString(),
        )
        return tokens.accessToken
      })
    } catch {
      throw new WazzupLabelMessagingError()
    }
  }

  private async request(
    workspaceId: string,
    sourceId: string,
    url: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    payload?: object,
  ): Promise<Record<string, unknown>> {
    // Only the official fixed host: a path built from IDs can never reach another origin.
    if (new URL(url).origin !== API_ORIGIN) throw new WazzupLabelMessagingError()
    const token = await this.auth(workspaceId, sourceId)
    const op = `${method} ${new URL(url).pathname.replace(UUID_IN_PATH, ':id')}`
    let response: Response
    try {
      response = await this.transport(url, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/json',
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      wazzupLabelLog({ op, workspaceId, connectionId: sourceId, outcome: 'network' })
      throw new WazzupLabelMessagingError('provider')
    }
    wazzupLabelLog({ op, workspaceId, connectionId: sourceId, status: response.status })
    if (!response.ok) throw new WazzupLabelMessagingError(failureFor(response.status))
    // DELETE and some POSTs answer 204 or an empty 200: nothing to read.
    if (response.status === 204 || response.headers.get('content-length') === '0') return {}
    return safeJson(response)
  }

  private api(
    workspaceId: string,
    sourceId: string,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    payload?: object,
    query?: Record<string, string>,
  ) {
    const url = new URL(path, API_ORIGIN)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value)
    return this.request(workspaceId, sourceId, url.toString(), method, payload)
  }

  // ── Channels (checklist 06–14) ────────────────────────────────────────────────────────────

  async listChannels(workspaceId: string, sourceId: string): Promise<WazzupLabelChannel[]> {
    const body = await this.api(workspaceId, sourceId, 'GET', '/v2/channels')
    const data = body['data']
    if (!Array.isArray(data) || data.length > 200) throw new WazzupLabelMessagingError('provider')
    return data.flatMap((item) => {
      const channel = channelOf(item)
      return channel ? [channel] : []
    })
  }

  async getChannel(workspaceId: string, sourceId: string, channelId: string) {
    const channel = channelOf(
      (await this.api(workspaceId, sourceId, 'GET', `/v2/channels/${channelPath(channelId)}`))[
        'data'
      ],
    )
    if (!channel) throw new WazzupLabelMessagingError('provider')
    return channel
  }

  async createChannel(
    workspaceId: string,
    sourceId: string,
    transport: string,
    name: string | null,
  ) {
    if (!CHANNEL_TRANSPORTS.has(transport)) throw new WazzupLabelMessagingError('validation')
    const channel = channelOf(
      (
        await this.api(workspaceId, sourceId, 'POST', '/v2/channels', {
          transport,
          ...(name ? { name: name.slice(0, 100) } : {}),
        })
      )['data'],
    )
    if (!channel) throw new WazzupLabelMessagingError('provider')
    return channel
  }

  async reinitChannel(workspaceId: string, sourceId: string, channelId: string) {
    await this.api(workspaceId, sourceId, 'POST', `/v2/channels/${channelPath(channelId)}/reinit`)
  }

  /** The 2FA password goes straight to the provider; it is never stored or logged. */
  async channelPassword(
    workspaceId: string,
    sourceId: string,
    channelId: string,
    password: string,
  ) {
    if (!password || password.length > 256 || /[\r\n\0]/.test(password))
      throw new WazzupLabelMessagingError('validation')
    await this.api(
      workspaceId,
      sourceId,
      'POST',
      `/v2/channels/${channelPath(channelId)}/auth/2fa`,
      { password },
    )
  }

  async pairingCode(workspaceId: string, sourceId: string, channelId: string, phone: string) {
    if (!/^[1-9][0-9]{9,14}$/.test(phone)) throw new WazzupLabelMessagingError('validation')
    const data = record(
      (
        await this.api(
          workspaceId,
          sourceId,
          'POST',
          `/v2/channels/${channelPath(channelId)}/pairing-code`,
          { phone },
        )
      )['data'],
    )
    const code = data?.['code'] ?? data?.['pairing_code']
    if (typeof code !== 'string' || !/^[A-Z0-9-]{4,16}$/i.test(code))
      throw new WazzupLabelMessagingError('provider')
    return code
  }

  async deleteChannel(
    workspaceId: string,
    sourceId: string,
    channelId: string,
    deleteChats: boolean,
  ) {
    await this.api(
      workspaceId,
      sourceId,
      'DELETE',
      `/v2/channels/${channelPath(channelId)}`,
      undefined,
      { delete_chats: deleteChats ? 'true' : 'false' },
    )
  }

  // ── Users and roles (WL-08, 31, 32) ───────────────────────────────────────────────────────

  async listUsers(workspaceId: string, sourceId: string): Promise<WazzupLabelUser[]> {
    const data = (await this.api(workspaceId, sourceId, 'GET', '/v2/users'))['data']
    if (!Array.isArray(data)) throw new WazzupLabelMessagingError('provider')
    return data.flatMap((item) => {
      const user = record(item)
      const id = user?.['id']
      const name = user?.['name']
      return typeof id === 'string' && USER_ID.test(id)
        ? [{ id, name: typeof name === 'string' ? name.slice(0, 150) : null }]
        : []
    })
  }

  /**
   * Idempotent by id: POST adds users Wazzup does not have, PATCH renames the ones it has,
   * DELETE removes users who left AERA. A second run with the same list changes nothing.
   */
  async syncUsers(
    workspaceId: string,
    sourceId: string,
    users: readonly { id: string; name: string }[],
  ) {
    const wanted = users
      .filter((user) => USER_ID.test(user.id))
      .slice(0, 500)
      .map((user) => ({ id: user.id, name: user.name.trim().slice(0, 150) || user.id }))
    const current = await this.listUsers(workspaceId, sourceId)
    const known = new Map(current.map((user) => [user.id, user]))
    const added = wanted.filter((user) => !known.has(user.id))
    const renamed = wanted.filter(
      (user) => known.has(user.id) && known.get(user.id)!.name !== user.name,
    )
    const keep = new Set(wanted.map((user) => user.id))
    const removed = current.filter((user) => !keep.has(user.id))
    if (added.length) await this.api(workspaceId, sourceId, 'POST', '/v2/users', { data: added })
    if (renamed.length)
      await this.api(workspaceId, sourceId, 'PATCH', '/v2/users', { data: renamed })
    for (const user of removed)
      await this.api(workspaceId, sourceId, 'DELETE', `/v2/users/${encodeURIComponent(user.id)}`)
    return { added: added.length, renamed: renamed.length, removed: removed.length }
  }

  async userRoles(workspaceId: string, sourceId: string): Promise<Map<string, WazzupLabelRole>> {
    const data = record((await this.api(workspaceId, sourceId, 'GET', '/v2/settings'))['data'])
    const rows = data?.['user_roles']
    const roles = new Map<string, WazzupLabelRole>()
    if (Array.isArray(rows))
      for (const row of rows) {
        const item = record(row)
        const id = item?.['user_id']
        const role = item?.['role']
        if (typeof id === 'string' && USER_ID.test(id) && LABEL_ROLES.has(role as WazzupLabelRole))
          roles.set(id, role as WazzupLabelRole)
      }
    return roles
  }

  async setUserRoles(
    workspaceId: string,
    sourceId: string,
    roles: readonly { userId: string; role: WazzupLabelRole }[],
  ) {
    const rows = roles.filter((item) => USER_ID.test(item.userId) && LABEL_ROLES.has(item.role))
    if (!rows.length) return
    await this.api(workspaceId, sourceId, 'PATCH', '/v2/settings', {
      data: { user_roles: rows.map((item) => ({ user_id: item.userId, role: item.role })) },
    })
  }

  // ── Chats window and the unanswered counter (28–30, 37) ───────────────────────────────────

  async chatsLink(
    workspaceId: string,
    sourceId: string,
    input: {
      user: { id: string; name: string }
      scope: 'global' | 'card'
      chat?: { chatType: string; chatId: string }
    },
  ): Promise<string> {
    if (!USER_ID.test(input.user.id) || (input.scope === 'card') !== Boolean(input.chat))
      throw new WazzupLabelMessagingError('validation')
    if (input.chat && (!CHAT_TYPE.test(input.chat.chatType) || !CHAT_ID.test(input.chat.chatId)))
      throw new WazzupLabelMessagingError('validation')
    const data = record(
      (
        await this.api(workspaceId, sourceId, 'POST', '/v2/iframe-links/chats', {
          user: { id: input.user.id, name: input.user.name.slice(0, 150) },
          scope: input.scope,
          ...(input.chat
            ? { filter: [{ chat_type: input.chat.chatType, chat_id: input.chat.chatId }] }
            : {}),
        })
      )['data'],
    )
    const url = data?.['url'] ?? data?.['link']
    // Only an https page on the provider's own domain may be framed by the cabinet.
    if (typeof url !== 'string' || !IFRAME_URL.test(url))
      throw new WazzupLabelMessagingError('provider')
    return url
  }

  /**
   * Wazzup's own channels window, the checklist's alternative to POST /v2/channels: the same
   * iframe-links family, scope «global» with channel management turned on. Used when the
   * channels API is not open to a Label account.
   */
  async channelsLink(workspaceId: string, sourceId: string, user: { id: string; name: string }) {
    if (!USER_ID.test(user.id)) throw new WazzupLabelMessagingError('validation')
    const data = record(
      (
        await this.api(workspaceId, sourceId, 'POST', '/v2/iframe-links/channels', {
          user: { id: user.id, name: user.name.slice(0, 150) },
          scope: 'global',
          options: { channels_management: true },
        })
      )['data'],
    )
    const url = data?.['url'] ?? data?.['link']
    if (typeof url !== 'string' || !IFRAME_URL.test(url))
      throw new WazzupLabelMessagingError('provider')
    return url
  }

  async unansweredCount(workspaceId: string, sourceId: string, userId: string) {
    if (!USER_ID.test(userId)) throw new WazzupLabelMessagingError('validation')
    const data = record(
      (
        await this.api(
          workspaceId,
          sourceId,
          'GET',
          `/v2/counters/unanswered/${encodeURIComponent(userId)}`,
        )
      )['data'],
    )
    const count = data?.['counter'] ?? data?.['count']
    const type = data?.['type']
    return {
      // Unknown stays null, never 0.
      count: typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null,
      kind: type === 'red' || type === 'grey' ? type : null,
    } as const
  }

  async resetUnanswered(
    workspaceId: string,
    sourceId: string,
    chat: { channelId: string; chatType: string; chatId: string },
  ) {
    if (!UUID.test(chat.channelId) || !CHAT_TYPE.test(chat.chatType) || !CHAT_ID.test(chat.chatId))
      throw new WazzupLabelMessagingError('validation')
    await this.api(workspaceId, sourceId, 'DELETE', '/v2/chats/unanswered', {
      data: [{ channel_id: chat.channelId, chat_type: chat.chatType, chat_id: chat.chatId }],
    })
  }

  // ── Message edit and delete (19, 20) ──────────────────────────────────────────────────────

  async editMessage(workspaceId: string, sourceId: string, messageId: string, text: string) {
    if (!UUID.test(messageId) || !text.trim() || text.length > 4000)
      throw new WazzupLabelMessagingError('validation')
    await this.api(workspaceId, sourceId, 'PATCH', `/v2/messages/${messageId}`, { text })
  }

  async deleteMessage(workspaceId: string, sourceId: string, messageId: string) {
    if (!UUID.test(messageId)) throw new WazzupLabelMessagingError('validation')
    await this.api(workspaceId, sourceId, 'DELETE', `/v2/messages/${messageId}`)
  }

  /**
   * Wazzup support says Label cannot call /v2/channels. Derive provenance
   * exclusively from our authenticated inbound history plus signed channel
   * status; never use a White Label-only endpoint or arbitrary browser IDs.
   * A known inbound proves identity, not provider availability in real time.
   */
  async channels(workspaceId: string, sourceId: string): Promise<LabelProviderChannel[]> {
    try {
      const repo = await this.runtime.store.forWorkspace(workspaceId)
      const source = (await repo.listConnections()).find(
        (entry) =>
          entry.id === sourceId &&
          entry.workspaceId === workspaceId &&
          entry.providerKey === 'wazzup_label' &&
          entry.health.status !== 'disconnected',
      )
      if (!source) throw new WazzupLabelMessagingError()
      const [messages, statuses] = await Promise.all([
        this.messages.listAll(repo, sourceId),
        this.events.channelStatuses(repo, sourceId),
      ])
      const proven = new Map<string, LabelProviderChannel>()
      for (const message of messages) {
        if (message.direction !== 'inbound') continue
        const transport =
          message.chatType === 'whatsgroup'
            ? 'whatsapp'
            : message.chatType === 'telegroup'
              ? 'telegram'
              : message.chatType === 'maxgroup'
                ? 'max'
                : message.chatType
        const state = statuses.get(message.channelId)
        proven.set(message.channelId, {
          id: message.channelId,
          transport,
          name: 'Wazzup Label',
          active: source.health.status === 'healthy' && state !== 'disabled' && state !== 'init',
        })
      }
      return [...proven.values()]
    } catch {
      throw new WazzupLabelMessagingError()
    }
  }

  /** Exact recipient was previously attested by a signed inbound message. */
  async canSend(workspaceId: string, address: LabelInboxRecipient): Promise<boolean> {
    try {
      const repo = await this.runtime.store.forWorkspace(workspaceId)
      const sources = await repo.listConnections()
      if (
        !sources.some(
          (s) =>
            s.id === address.sourceConnectionId &&
            s.workspaceId === workspaceId &&
            s.providerKey === 'wazzup_label' &&
            s.health.status === 'healthy',
        )
      )
        return false
      const [events, statuses] = await Promise.all([
        this.messages.listAll(repo, address.sourceConnectionId),
        this.events.channelStatuses(repo, address.sourceConnectionId),
      ])
      if (
        statuses.get(address.channelId) === 'disabled' ||
        statuses.get(address.channelId) === 'init'
      )
        return false
      return events.some(
        (e) =>
          e.direction === 'inbound' &&
          e.channelId === address.channelId &&
          e.chatId === address.chatId &&
          e.chatType === address.chatType,
      )
    } catch {
      return false
    }
  }

  async send(
    workspaceId: string,
    address: LabelInboxRecipient,
    text: string,
    extMessageId: string,
    options: { contentUri?: string; quotedMessageId?: string } = {},
  ): Promise<string> {
    // A message is text OR one attachment, never both (checklist 23).
    const attachment = options.contentUri
    if (attachment !== undefined && (text !== '' || !CONTENT_URI.test(attachment)))
      throw new WazzupLabelMessagingError('validation')
    if (options.quotedMessageId !== undefined && !UUID.test(options.quotedMessageId))
      throw new WazzupLabelMessagingError('validation')
    if (
      !UUID.test(address.channelId) ||
      !UUID.test(extMessageId) ||
      !/^[0-9A-Za-z_.:@-]{1,256}$/.test(address.chatId) ||
      (attachment === undefined && (text.trim() !== text || !text.length || text.length > 4000))
    )
      throw new WazzupLabelMessagingError()
    // Verify the exact tenant/source/channel/recipient from signed inbound
    // data immediately before send; never rely on White Label channels API.
    // A revoked token or removed channel will still fail at provider POST.
    if (!(await this.canSend(workspaceId, address))) throw new WazzupLabelMessagingError('inactive')
    const result = await this.request(
      workspaceId,
      address.sourceConnectionId,
      MESSAGES_URL,
      'POST',
      {
        channel_id: address.channelId,
        recipient: { chat_type: address.chatType, chat_id: address.chatId },
        ...(attachment !== undefined ? { content_uri: attachment } : { text }),
        ...(options.quotedMessageId ? { quoted_message_id: options.quotedMessageId } : {}),
        ext_message_id: extMessageId,
      },
    )
    const data = record(result['data'])
    const requestId = data?.['request_id']
    if (typeof requestId !== 'string' || !UUID.test(requestId))
      throw new WazzupLabelMessagingError('provider')
    // Accepted for sending, not delivered: delivery comes only from message.status_update.
    wazzupLabelLog({
      op: 'message.queued',
      workspaceId,
      connectionId: address.sourceConnectionId,
      channelId: address.channelId,
      requestId,
      extMessageId,
    })
    return requestId
  }
}

// ── Outbound files (checklist 16) ─────────────────────────────────────────────────────────────

const FILES = 'wazzup-label.outbound-files.v1'
/** Wazzup fetches the file by URL; the link works this long and then the file is deleted. */
const FILE_TTL_MS = 24 * 60 * 60_000
/** The same limits as Core attachments: these types, up to 2 MB. */
export const WAZZUP_LABEL_FILE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
])
export const WAZZUP_LABEL_FILE_MAX_BYTES = 2_000_000
const PUBLIC_FILES = 'https://api.aera-platform.ru/v1/public/wazzup-label/files/'

export type WazzupLabelOutboundFile = Readonly<{
  fileName: string
  contentType: string
  contentBase64: string
}>

/**
 * A file sent to a Wazzup chat is kept in the tenant's documents and offered to Wazzup by an
 * unguessable signed link that expires; nothing else can be read through it.
 */
export class WazzupLabelOutboundFiles {
  private readonly key: Buffer
  constructor(
    credentialsKeyBase64: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    const root = Buffer.from(credentialsKeyBase64, 'base64')
    if (root.length !== 32) throw new Error('WAZZUP_LABEL_FILE_KEY_MISSING')
    this.key = createHmac('sha256', root).update('AERA_WAZZUP_LABEL_OUTBOUND_FILES_V1').digest()
  }

  /** Validates the file; null when its type or size is not allowed. */
  static check(file: unknown): WazzupLabelOutboundFile | null {
    const item = record(file)
    const fileName = item?.['fileName']
    const contentType = item?.['contentType']
    const contentBase64 = item?.['contentBase64']
    if (
      typeof fileName !== 'string' ||
      !fileName.trim() ||
      fileName.length > 200 ||
      typeof contentType !== 'string' ||
      !WAZZUP_LABEL_FILE_TYPES.has(contentType) ||
      typeof contentBase64 !== 'string' ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(contentBase64)
    )
      return null
    const bytes = Math.floor((contentBase64.replace(/=+$/, '').length * 3) / 4)
    if (bytes < 1 || bytes > WAZZUP_LABEL_FILE_MAX_BYTES) return null
    return { fileName: fileName.trim().replace(/[\r\n"\\/]/g, '_'), contentType, contentBase64 }
  }

  private sign(payload: string) {
    return createHmac('sha256', this.key).update(payload).digest('base64url')
  }

  async put(repo: WorkspaceRepository, file: WazzupLabelOutboundFile): Promise<string> {
    const at = this.now()
    for (const doc of await repo.listWorkspaceDocuments(FILES))
      if (Date.parse(String(doc.doc['expiresAt'])) <= at.getTime())
        await repo.deleteWorkspaceDocument(FILES, doc.id)
    const id = randomUUID()
    const expiresAt = new Date(at.getTime() + FILE_TTL_MS).toISOString()
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: FILES,
      id,
      doc: { ...file, expiresAt },
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
    })
    const payload = Buffer.from(
      JSON.stringify([repo.workspaceId, id, Date.parse(expiresAt)]),
    ).toString('base64url')
    return `${PUBLIC_FILES}${payload}.${this.sign(payload)}`
  }

  /** The workspace and file a link names, or null for a forged or expired link. */
  verify(token: string): { workspaceId: string; id: string } | null {
    const [payload, signature, extra] = token.split('.')
    if (!payload || !signature || extra !== undefined || payload.length > 400) return null
    const expected = Buffer.from(this.sign(payload))
    const given = Buffer.from(signature)
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
    try {
      const [workspaceId, id, expires] = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as [unknown, unknown, unknown]
      if (typeof workspaceId !== 'string' || typeof id !== 'string' || typeof expires !== 'number')
        return null
      if (expires <= this.now().getTime()) return null
      return { workspaceId, id }
    } catch {
      return null
    }
  }

  async read(repo: WorkspaceRepository, id: string): Promise<WazzupLabelOutboundFile | null> {
    const doc = await repo.getWorkspaceDocument(FILES, id)
    if (!doc || Date.parse(String(doc.doc['expiresAt'])) <= this.now().getTime()) return null
    return WazzupLabelOutboundFiles.check(doc.doc)
  }
}
