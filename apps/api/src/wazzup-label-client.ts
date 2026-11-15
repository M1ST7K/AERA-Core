import type { CredentialVault } from '@aera/integration-runtime'
import type { TeamTenantStore } from './team'
import { type WazzupLabelConfig, wazzupLabelRefresh } from './wazzup-label-oauth'
import { exchangeWazzupLabelTokens } from './wazzup-label-token-http'

/** Official customer OAuth API only. Never use the unrelated Wazzup v3 API-key sender. */
const ROOT = 'https://tech.wazzup24.com'
const CHANNELS_URL = ROOT + '/v2/channels'
const SEND_URL = ROOT + '/v2/messages'
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const TRANSPORTS = new Set([
  'whatsapp', 'wapi', 'telegram', 'tgapi', 'whatsgroup', 'telegroup',
  'instagram', 'viber', 'vk', 'avito', 'max', 'maxbot', 'maxgroup',
])
const MAX_BYTES = 64 * 1024
const RECHECK_MS = 25_000

export type WazzupLabelProviderChannel = Readonly<{
  id: string
  transport: string
  status: 'active' | 'init' | 'disabled'
  name: string
}>

export class WazzupLabelClientError extends Error {
  constructor(readonly reason: 'unavailable' | 'authorization' | 'channel_inactive' | 'response_invalid') {
    super('WAZZUP_LABEL_PROVIDER_' + reason.toUpperCase())
    this.name = 'WazzupLabelClientError'
  }
}

const invalid = (reason: WazzupLabelClientError['reason']): never => {
  throw new WazzupLabelClientError(reason)
}
const obj = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null

/** Consume provider bodies with a hard cap, never mirror their diagnostics or credentials. */
async function jsonResponse(response: Response, allowed: readonly number[]): Promise<unknown> {
  if (!allowed.includes(response.status)) return invalid(response.status === 401 || response.status === 403 ? 'authorization' : 'unavailable')
  if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? ''))
    return invalid('response_invalid')
  const claimed = response.headers.get('content-length')
  if (claimed && (!/^\d+$/.test(claimed) || Number(claimed) > MAX_BYTES))
    return invalid('response_invalid')
  if (!response.body) return invalid('response_invalid')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BYTES) return invalid('response_invalid')
      chunks.push(Buffer.from(value))
    }
  } catch {
    return invalid('unavailable')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown
  } catch {
    return invalid('response_invalid')
  }
}

function parseChannels(value: unknown): WazzupLabelProviderChannel[] {
  const data = obj(value)?.['data']
  if (!Array.isArray(data) || data.length > 200) return invalid('response_invalid')
  const seen = new Set<string>()
  return data.flatMap((raw: unknown) => {
    const c = obj(raw)
    if (!c) return invalid('response_invalid')
    const id = c['channel_id']
    const transport = c['transport']
    const status = c['status'] ?? c['state']
    if (typeof id !== 'string' || !UUID.test(id) ||
        typeof transport !== 'string' || transport.length > 24 ||
        (status !== 'active' && status !== 'init' && status !== 'disabled') ||
        seen.has(id))
      return invalid('response_invalid')
    seen.add(id)
    if (!TRANSPORTS.has(transport)) return []
    const name = typeof c['name'] === 'string' ? c['name'].slice(0, 100).trim() : ''
    return [{ id, transport, status, name: name || transport }]
  })
}

export function providerChannelMatchesChat(transport: string, chatType: string): boolean {
  return transport === chatType ||
    (transport === 'wapi' && chatType === 'whatsapp') ||
    (transport === 'tgapi' && chatType === 'telegram') ||
    (transport === 'maxbot' && chatType === 'max') ||
    (transport === 'whatsapp' && chatType === 'whatsgroup') ||
    (transport === 'telegram' && chatType === 'telegroup') ||
    (transport === 'max' && chatType === 'maxgroup')
}

/**
 * Server-only customer OAuth client. Every read/send verifies the encrypted credential
 * belongs to an active source in the requested tenant; refresh is guarded by the
 * repository's credential lock, persists rotated tokens, and never logs vendor bodies.
 */
export class WazzupLabelClient {
  private readonly cache = new Map<string, { expires: number; rows: WazzupLabelProviderChannel[] }>()

  constructor(
    private readonly store: TeamTenantStore,
    private readonly vault: CredentialVault,
    private readonly config: WazzupLabelConfig,
    private readonly now: () => Date = () => new Date(),
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async withToken<T>(
    workspaceId: string,
    connectionId: string,
    action: (accessToken: string) => Promise<T>,
  ): Promise<T> {
    const repo = await this.store.forWorkspace(workspaceId)
    return repo.withCredentialLock('wazzup-label-connection', async () => {
      const source = await repo.getConnection(connectionId)
      if (!source || source.workspaceId !== workspaceId ||
          source.providerKey !== 'wazzup_label' || source.health.status === 'disconnected')
        return invalid('authorization')
      const credentials = await this.vault.get(repo, { workspaceId, connectionId })
        .catch(() => invalid('authorization'))
      let accessToken = credentials['accessToken']
      const expiry = credentials['expiresAt']
      if (typeof accessToken !== 'string' || accessToken.length < 1 ||
          typeof expiry !== 'string' || !Number.isFinite(Date.parse(expiry)))
        return invalid('authorization')
      if (Date.parse(expiry) - this.now().getTime() < 90_000) {
        const refreshToken = credentials['refreshToken']
        if (typeof refreshToken !== 'string' || !refreshToken) return invalid('authorization')
        try {
          const updated = await exchangeWazzupLabelTokens(
            wazzupLabelRefresh(this.config, refreshToken), this.now(), this.fetcher,
          )
          await this.vault.put(
            repo, { workspaceId, connectionId, providerKey: 'wazzup_label' },
            { ...credentials, ...updated }, this.now().toISOString(),
          )
          accessToken = updated.accessToken
        } catch {
          return invalid('authorization')
        }
      }
      return action(accessToken)
    })
  }

  private async request(url: string, token: string, method: 'GET' | 'POST', body?: string) {
    try {
      return await this.fetcher(url, {
        method,
        headers: {
          authorization: 'Bearer ' + token,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      return invalid('unavailable')
    }
  }

  private async remoteChannels(token: string): Promise<WazzupLabelProviderChannel[]> {
    return parseChannels(await jsonResponse(
      await this.request(CHANNELS_URL, token, 'GET'), [200],
    ))
  }

  async channels(workspaceId: string, connectionId: string, fresh = false): Promise<WazzupLabelProviderChannel[]> {
    const key = JSON.stringify([workspaceId, connectionId])
    const cached = this.cache.get(key)
    if (!fresh && cached && cached.expires > this.now().getTime())
      return this.withToken(workspaceId, connectionId, async () => cached.rows)
    const rows = await this.withToken(workspaceId, connectionId, (token) => this.remoteChannels(token))
    if (this.cache.size >= 256) this.cache.clear()
    this.cache.set(key, { rows, expires: this.now().getTime() + RECHECK_MS })
    return rows
  }

  async send(
    workspaceId: string,
    connectionId: string,
    target: { channelId: string; chatType: string; chatId: string },
    text: string,
    extMessageId: string,
  ): Promise<string> {
    if (!UUID.test(target.channelId) || !/^[A-Za-z0-9_.:@-]{1,256}$/.test(target.chatId) ||
        !TRANSPORTS.has(target.chatType) || !UUID.test(extMessageId) ||
        !text.trim() || text.length > 4000)
      return invalid('response_invalid')
    // Recheck directly at the provider INSIDE the same credential lock as sending.
    return this.withToken(workspaceId, connectionId, async (token) => {
      const channels = await this.remoteChannels(token)
      if (!channels.some((c) => c.id === target.channelId && c.status === 'active' &&
          providerChannelMatchesChat(c.transport, target.chatType)))
        return invalid('channel_inactive')
      const payload = await jsonResponse(await this.request(SEND_URL, token, 'POST', JSON.stringify({
        channel_id: target.channelId,
        recipient: { chat_type: target.chatType, chat_id: target.chatId },
        text,
        ext_message_id: extMessageId,
      })), [200, 201, 202])
      const requestId = obj(obj(payload)?.['data'])?.['request_id']
      if (typeof requestId !== 'string' || !UUID.test(requestId))
        return invalid('response_invalid')
      return requestId
    })
  }
}
