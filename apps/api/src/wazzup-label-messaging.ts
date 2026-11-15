import type { IntegrationRuntime } from '@aera/integration-runtime'
import { exchangeWazzupLabelTokens } from './wazzup-label-token-http'
import { wazzupLabelRefresh, type WazzupLabelConfig } from './wazzup-label-oauth'
import type { LabelInboxRecipient } from './wazzup-label-inbox'

/**
 * Customer OAuth v2 only. The legacy Wazzup API-key connector must never
 * send Label messages or fetch Label channels. Provider status is checked
 * against the exact encrypted inbound channel/recipient on every send.
 * No raw tokens, chat IDs or upstream bodies are exposed by errors.
 * https://wazzup24.com/help/api/channels/
 * https://wazzup24.com/help/api/messages/
 */
const CHANNELS_URL = 'https://tech.wazzup24.com/v2/channels'
const MESSAGES_URL = 'https://tech.wazzup24.com/v2/messages'
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27,40}$/i
const MAX_BYTES = 64 * 1024
const CHANNELS_TTL = 20_000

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

function transportMatches(chatType: string, transport: string): boolean {
  if (chatType === 'whatsapp' || chatType === 'whatsgroup')
    return transport === 'whatsapp' || transport === 'wapi'
  if (chatType === 'telegram' || chatType === 'telegroup')
    return transport === 'telegram' || transport === 'tgapi'
  if (chatType === 'max' || chatType === 'maxgroup')
    return transport === 'max' || transport === 'maxbot'
  return chatType === transport
}

export class WazzupLabelMessaging {
  private readonly cached = new Map<string, { until: number; channels: LabelProviderChannel[] }>()

  constructor(
    private readonly runtime: IntegrationRuntime,
    private readonly config: WazzupLabelConfig,
    private readonly transport: typeof fetch = fetch,
    private readonly now: () => Date = () => new Date(),
  ) {}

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

  async channels(workspaceId: string, sourceId: string, fresh = false): Promise<LabelProviderChannel[]> {
    // Never trust a cached list without first verifying the tenant/source.
    // A foreign workspace must never disclose tenant lookup errors or channels.
    try {
      const repo = await this.runtime.store.forWorkspace(workspaceId)
      if (!(await repo.listConnections()).some((source) =>
        source.id === sourceId && source.workspaceId === workspaceId &&
        source.providerKey === 'wazzup_label' && source.health.status !== 'disconnected'))
        throw new WazzupLabelMessagingError()
    } catch {
      throw new WazzupLabelMessagingError()
    }
    const key = workspaceId + ':' + sourceId
    const hit = this.cached.get(key)
    if (!fresh && hit && hit.until > this.now().getTime()) return hit.channels
    const response = await this.request(workspaceId, sourceId, CHANNELS_URL, 'GET')
    const data = response['data']
    if (!Array.isArray(data) || data.length > 200)
      throw new WazzupLabelMessagingError('provider')
    const channels = data.flatMap((raw): LabelProviderChannel[] => {
      const ch = record(raw)
      if (!ch || typeof ch['channel_id'] !== 'string' || !UUID.test(ch['channel_id']) ||
          typeof ch['transport'] !== 'string' || !/^[a-z]{2,24}$/.test(ch['transport']))
        return []
      return [{
        id: ch['channel_id'], transport: ch['transport'],
        name: typeof ch['name'] === 'string' ? ch['name'].slice(0, 100) : '',
        // status replaces deprecated state; fall back only for older responses.
        active: ch['status'] === 'active' ||
          (ch['status'] === undefined && ch['state'] === 'active'),
      }]
    })
    if (this.cached.size >= 256) this.cached.clear()
    this.cached.set(key, { channels, until: this.now().getTime() + CHANNELS_TTL })
    return channels
  }

  async canSend(workspaceId: string, address: LabelInboxRecipient): Promise<boolean> {
    try {
      const channels = await this.channels(workspaceId, address.sourceConnectionId)
      return channels.some((ch) => ch.id === address.channelId && ch.active &&
        transportMatches(address.chatType, ch.transport))
    } catch { return false }
  }

  async send(
    workspaceId: string, address: LabelInboxRecipient, text: string, extMessageId: string,
  ): Promise<string> {
    if (!UUID.test(address.channelId) || !UUID.test(extMessageId) ||
      !/^[0-9A-Za-z_.:@-]{1,256}$/.test(address.chatId) ||
      text.trim() !== text || !text.length || text.length > 4000)
      throw new WazzupLabelMessagingError()
    // Force fresh status per send. If revoked, never try a different account,
    // an ambiguous channel, or the old API-key adapter as a fallback.
    const active = (await this.channels(workspaceId, address.sourceConnectionId, true))
      .some((ch) => ch.id === address.channelId && ch.active &&
        transportMatches(address.chatType, ch.transport))
    if (!active) throw new WazzupLabelMessagingError('inactive')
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
