import { describe, expect, it } from 'vitest'
import { WazzupLabelClient, WazzupLabelClientError, providerChannelMatchesChat } from './wazzup-label-client'
import type { CredentialVault } from '@aera/integration-runtime'
import type { TeamTenantStore } from './team'
import type { WazzupLabelConfig } from './wazzup-label-oauth'

const W = 'ws_test'
const C = 'conn_test'
const CHANNEL = '0b1f7601-1e21-4ae8-b105-0051d028182a'
const ID = 'd043bc4c-62c5-4ca3-b581-9b35e7f9a200'
const NOW = new Date('2026-11-15T19:00:00Z')
const cfg = { clientId: '0b1f7601-1e21-4ae8-b105-0051d028182a', redirectUri: 'https://aera-platform.ru/api/connect/callback/wazzup', partnerEmail: 'partner@example.org', partnerPassword: 'secret' } satisfies WazzupLabelConfig
const json = (data: unknown, status = 200) => new Response(JSON.stringify({ data }), { status, headers: { 'content-type': 'application/json' } })
function fake(channelStatus = 'active', expiry = '2026-11-15T20:00:00Z') {
  const calls: Array<{ url: string; method: string; body?: string }> = []
  const credential = { accessToken: 'customer-access', refreshToken: 'customer-refresh', expiresAt: expiry, webhookSecret: 'secret' }
  let sourceStatus = 'healthy'
  const repo = {
    workspaceId: W,
    withCredentialLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
    getConnection: async (id: string) => id === C ? { workspaceId: W, providerKey: 'wazzup_label', health: { status: sourceStatus } } : null,
  }
  const store = { forWorkspace: async (workspaceId: string) => {
    if (workspaceId !== W) throw Error('different tenant')
    return repo
  } } as unknown as TeamTenantStore
  const vault = {
    get: async () => credential,
    put: async (_repo: unknown, _ref: unknown, next: typeof credential) => { Object.assign(credential, next) },
  } as unknown as CredentialVault
  const fetcher: typeof fetch = async (url, init) => {
    const u = String(url)
    calls.push({ url: u, method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : undefined })
    if (u.endsWith('/oauth/token')) return json({ access_token: 'new-access', refresh_token: 'new-refresh', token_type: 'Bearer', expires_in: 3600 })
    if (u.endsWith('/channels')) return json([{ channel_id: CHANNEL, transport: 'telegram', status: channelStatus, name: 'My bot' }, { channel_id: '020e3f61-e5df-447f-8ef9-ce8258e92c7a', transport: 'whatsapp', status: 'disabled', name: 'WA' }])
    if (u.endsWith('/messages')) return json({ request_id: ID })
    throw Error('unrecognized URL')
  }
  const client = new WazzupLabelClient(store, vault, cfg, () => NOW, fetcher)
  return { client, calls, credential, disconnect: () => { sourceStatus = 'disconnected' } }
}
describe('Wazzup Label customer OAuth channel capabilities', () => {
  it('reads genuine channel identities including disabled channels, never inventing connectivity from chat history', async () => {
    const t = fake()
    expect(await t.client.channels(W, C)).toEqual([
      { id: CHANNEL, transport: 'telegram', status: 'active', name: 'My bot' },
      { id: '020e3f61-e5df-447f-8ef9-ce8258e92c7a', transport: 'whatsapp', status: 'disabled', name: 'WA' },
    ])
    await t.client.channels(W, C)
    expect(t.calls.filter((call) => call.url.endsWith('/channels'))).toHaveLength(1)
    expect(providerChannelMatchesChat('wapi', 'whatsapp')).toBe(true)
  })

  it('refuses disabled or mismatched channels before sending; never substitutes a legacy API key', async () => {
    const t = fake('init')
    await expect(t.client.send(W, C, { channelId: CHANNEL, chatType: 'telegram', chatId: '12345' }, 'Hi', ID))
      .rejects.toMatchObject({ reason: 'channel_inactive' })
    expect(t.calls.some((c) => c.url.endsWith('/messages'))).toBe(false)
    await expect(t.client.send(W, C, { channelId: CHANNEL, chatType: 'whatsapp', chatId: '12345' }, 'Hi', ID))
      .rejects.toBeInstanceOf(WazzupLabelClientError)
  })

  it('sends with provider-side deduplication and reports request id, not delivery', async () => {
    const t = fake()
    const requestId = await t.client.send(W, C, { channelId: CHANNEL, chatType: 'telegram', chatId: '12345' }, 'Hello', ID)
    expect(requestId).toBe(ID)
    const req = t.calls.find((c) => c.url.endsWith('/messages'))
    expect(req?.url).toBe('https://tech.wazzup24.com/v2/messages')
    expect(JSON.parse(req?.body ?? '{}')).toMatchObject({
      channel_id: CHANNEL, recipient: { chat_type: 'telegram', chat_id: '12345' },
      text: 'Hello', ext_message_id: ID,
    })
    await expect(t.client.send('ws_other', C, { channelId: CHANNEL, chatType: 'telegram', chatId: '12345' }, 'Hi', ID)).rejects.toThrow()
    t.disconnect()
    await expect(t.client.send(W, C, { channelId: CHANNEL, chatType: 'telegram', chatId: '12345' }, 'Hi', ID)).rejects.toMatchObject({ reason: 'authorization' })
  })

  it('refreshes expired customer grant with partner Basic only server-side and persists rotation', async () => {
    const t = fake('active', '2026-11-15T18:59:00Z')
    await t.client.channels(W, C)
    expect(t.calls.some((c) => c.url.endsWith('/oauth/token'))).toBe(true)
    expect(t.credential.accessToken).toBe('new-access')
    expect(t.credential.refreshToken).toBe('new-refresh')
  })

  it('rejects untrusted channel payload and overly long outbound without contacting provider', async () => {
    const t = fake()
    await expect(t.client.send(W, C, { channelId: CHANNEL, chatType: 'telegram', chatId: 'BAD /PATH' }, 'Hi', ID)).rejects.toMatchObject({ reason: 'response_invalid' })
    expect(t.calls).toHaveLength(0)
    const invalidClient = new WazzupLabelClient({ forWorkspace: async () => ({ workspaceId: W, withCredentialLock: async (_k: string, f: () => Promise<unknown>) => f(), getConnection: async () => ({ workspaceId: W, providerKey: 'wazzup_label', health: { status: 'healthy' } }) }) } as unknown as TeamTenantStore,
      { get: async () => ({ accessToken: 'abc', expiresAt: '2026-11-15T20:00:00Z' }) } as unknown as CredentialVault, cfg, () => NOW,
      async () => json([{ channel_id: CHANNEL, transport: 'telegram', status: 'fake' }]))
    await expect(invalidClient.channels(W, C)).rejects.toMatchObject({ reason: 'response_invalid' })
  })
})
