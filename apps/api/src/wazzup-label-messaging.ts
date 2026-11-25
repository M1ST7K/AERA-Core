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
 const MESSAGES_URL = 'https://tech.wazzup24.com/v2/messages'
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27,40}$/i
const MAX_BYTES = 64 * 1024
 
export type LabelProviderChannel = Readonly<{
  id: string
  transport: string
  name: string
  active: boolean
}>

export class WazzupLabelMessagingError extends Error {
  constructor(readonly reason: 'unavailable' | 'inactive' | 'provider' = 'unavailable') {
    super('WAZZUP_LABEL_MESSAGING_UNAVAILABLE')
    this.name = 'WazzupLabelMessagingError'
  }
}

const record = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null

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
  } catch { /* Do not echo upstream JSON, PII or credentials. */ }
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
      if (!(await repo.listConnections()).some((source) =>
        source.id === sourceId && source.workspaceId === workspaceId &&
        source.providerKey === 'wazzup_label' && source.health.status !== 'disconnected'))
        throw new WazzupLabelMessagingError()
      const stored = await repo.getCredential(sourceId)
      if (!stored || stored.providerKey !== 'wazzup_label')
        throw new WazzupLabelMessagingError()
      const ref = { workspaceId, connectionId: sourceId, providerKey: 'wazzup_label' }
      const credentials = await this.runtime.vault.get(repo, ref)
      const accessToken = credentials['accessToken']
      const expires = Date.parse(credentials['expiresAt'] ?? '')
      if (accessToken && Number.isFinite(expires) && expires > this.now().getTime() + 45_000)
        return accessToken
      return await repo.withCredentialLock('wazzup-label-refresh-' + sourceId, async () => {
        const fresh = await this.runtime.vault.get(repo, ref)
        const expiry = Date.parse(fresh['expiresAt'] ?? '')
        if (fresh['accessToken'] && Number.isFinite(expiry) && expiry > this.now().getTime() + 45_000)
          return fresh['accessToken']
        if (!fresh['refreshToken']) throw new WazzupLabelMessagingError()
        const tokens = await exchangeWazzupLabelTokens(
          wazzupLabelRefresh(this.config, fresh['refreshToken']), this.now(), this.transport,
        )
        await this.runtime.vault.put(repo, ref, {
          ...fresh, accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt,
        }, this.now().toISOString())
        return tokens.accessToken
      })
    } catch {
      throw new WazzupLabelMessagingError()
    }
  }

  private async request(
    workspaceId: string, sourceId: string, url: string,
    method: 'GET' | 'POST', payload?: object,
  ): Promise<Record<string, unknown>> {
    const token = await this.auth(workspaceId, sourceId)
    let response: Response
    try {
      response = await this.transport(url, {
        method, headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/json',
          ...(payload ? { 'content-type': 'application/json' } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      })
    } catch {
      throw new WazzupLabelMessagingError('provider')
    }
    if (!response.ok) throw new WazzupLabelMessagingError(response.status === 401 || response.status === 403 ? 'unavailable' : 'provider')
    return safeJson(response)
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
      const source = (await repo.listConnections()).find((entry) =>
        entry.id === sourceId && entry.workspaceId === workspaceId &&
        entry.providerKey === 'wazzup_label' && entry.health.status !== 'disconnected')
      if (!source) throw new WazzupLabelMessagingError()
      const [messages, statuses] = await Promise.all([
        this.messages.listAll(repo, sourceId), this.events.channelStatuses(repo, sourceId),
      ])
      const proven = new Map<string, LabelProviderChannel>()
      for (const message of messages) {
        if (message.direction !== 'inbound') continue
        const transport = message.chatType === 'whatsgroup' ? 'whatsapp'
          : message.chatType === 'telegroup' ? 'telegram'
          : message.chatType === 'maxgroup' ? 'max' : message.chatType
        const state = statuses.get(message.channelId)
        proven.set(message.channelId, {
          id: message.channelId, transport, name: 'Wazzup Label',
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
      if (!sources.some((s) => s.id === address.sourceConnectionId &&
          s.workspaceId === workspaceId && s.providerKey === 'wazzup_label' &&
          s.health.status === 'healthy')) return false
      const [events, statuses] = await Promise.all([
        this.messages.listAll(repo, address.sourceConnectionId),
        this.events.channelStatuses(repo, address.sourceConnectionId),
      ])
      if (statuses.get(address.channelId) === 'disabled' ||
          statuses.get(address.channelId) === 'init') return false
      return events.some((e) => e.direction === 'inbound' &&
        e.channelId === address.channelId && e.chatId === address.chatId &&
        e.chatType === address.chatType)
    } catch { return false }
  }

  async send(
    workspaceId: string, address: LabelInboxRecipient, text: string, extMessageId: string,
  ): Promise<string> {
    if (!UUID.test(address.channelId) || !UUID.test(extMessageId) ||
      !/^[0-9A-Za-z_.:@-]{1,256}$/.test(address.chatId) ||
      text.trim() !== text || !text.length || text.length > 4000)
      throw new WazzupLabelMessagingError()
    // Verify the exact tenant/source/channel/recipient from signed inbound
    // data immediately before send; never rely on White Label channels API.
    // A revoked token or removed channel will still fail at provider POST.
    if (!(await this.canSend(workspaceId, address)))
      throw new WazzupLabelMessagingError('inactive')
    const result = await this.request(workspaceId, address.sourceConnectionId, MESSAGES_URL, 'POST', {
      channel_id: address.channelId,
      recipient: { chat_type: address.chatType, chat_id: address.chatId },
      text,
      ext_message_id: extMessageId,
    })
    const data = record(result['data'])
    const requestId = data?.['request_id']
    if (typeof requestId !== 'string' || !UUID.test(requestId))
      throw new WazzupLabelMessagingError('provider')
    return requestId
  }
}
