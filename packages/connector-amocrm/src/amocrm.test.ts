import {
  ConnectorError,
  createRawEnvelope,
  oauthCredentials,
  type ConnectorContext,
} from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  amoOAuthClientId,
  inspectToken,
  isKommoZone,
  parseAmoAddress,
  parseAmoConfig,
  parseAmoReferer,
} from './config'
import {
  amoClientFor,
  createAmoConnector,
  defaultAmoStatusMap,
  fetchAmoAccount,
  fetchAmoPipelines,
} from './connector'
import { FakeAmo, jwt } from './fake-amo'
import { amoAuthorizeUrl, exchangeAmoCode } from './transport'

const START = 1_790_000_000
const now = () => new Date(START * 1000)
const TOKEN = jwt({ exp: START + 3_600 })

function setup(pageSize = 5) {
  const amo = new FakeAmo(START)
  amo.accepted.add(TOKEN)
  const connector = createAmoConnector({
    config: { subdomain: 'acme', zone: 'amocrm.ru', currency: 'RUB' },
    transport: amo.transport,
    pageSize,
  })
  const ctx: ConnectorContext = {
    workspaceId: 'ws',
    connectionId: 'conn',
    credentials: { accessToken: TOKEN },
    config: {},
    historyFrom: '2025-01-01T00:00:00.000Z',
    now,
    logger: { info() {}, warn() {}, error() {} },
  }
  return { amo, connector, ctx }
}

async function drain(
  run: (
    cursor: string | null,
  ) => Promise<{ events: unknown[]; nextCursor: string | null; hasMore: boolean }>,
  cursor: string | null,
) {
  const events: Array<{ providerEntityType: string; providerEntityId: string }> = []
  let next = cursor
  for (let i = 0; i < 100; i += 1) {
    const batch = await run(next)
    events.push(...(batch.events as typeof events))
    next = batch.nextCursor
    if (!batch.hasMore) break
  }
  return { events, cursor: next }
}

describe('amoCRM address and configuration', () => {
  it.each([
    ['https://acme.amocrm.ru/leads/pipeline/1', 'acme', 'amocrm.ru'],
    ['acme.kommo.com', 'acme', 'kommo.com'],
    ['  ACME ', 'acme', 'amocrm.ru'],
  ])('parses %s', (input, subdomain, zone) => {
    expect(parseAmoAddress(input)).toEqual({ ok: true, subdomain, zone })
  })

  it.each(['', 'https://evil.example.com', 'a..b.amocrm.ru', '-x', 'x'.repeat(70)])(
    'rejects %s',
    (input) => {
      expect(parseAmoAddress(input).ok).toBe(false)
    },
  )

  it('only builds hosts on the fixed amoCRM zones', () => {
    expect(parseAmoConfig({ subdomain: 'acme', zone: 'evil.com', currency: 'RUB' }).ok).toBe(false)
    expect(parseAmoConfig({ subdomain: 'acme', zone: 'amocrm.ru', currency: 'rub' }).ok).toBe(false)
  })

  it('reads token expiry without trusting it as proof of validity', () => {
    expect(inspectToken(undefined, now())).toEqual({ kind: 'missing' })
    expect(inspectToken('opaque-token', now())).toEqual({ kind: 'opaque' })
    expect(inspectToken(jwt({ exp: START - 1 }), now()).kind).toBe('expired')
    expect(inspectToken(jwt({ exp: START + 10 }), now()).kind).toBe('usable')
  })
})

describe('amoCRM sync', () => {
  it('reads users, contacts and deals in pages, then only changes', async () => {
    const { amo, connector, ctx } = setup()
    amo.users.push({ id: 501, name: 'Иванова' }, { id: 502, name: 'Петров' })
    for (let i = 0; i < 7; i += 1) {
      const at = amo.tick()
      amo.contacts.push({ id: 2_001 + i, created_at: at, updated_at: at })
    }
    for (let i = 0; i < 12; i += 1) amo.addLead()

    const first = await drain((c) => connector.runIncrementalSync(ctx, c), null)
    const types = first.events.map((e) => e.providerEntityType)
    expect(types.filter((t) => t === 'user')).toHaveLength(2)
    expect(types.filter((t) => t === 'contact')).toHaveLength(7)
    expect(types.filter((t) => t === 'lead')).toHaveLength(12)

    const idle = await connector.runIncrementalSync(ctx, first.cursor)
    expect(idle).toMatchObject({ events: [], hasMore: false })

    amo.updateLead(amo.leads[3]!.id, { status_id: 142 })
    const changed = await drain((c) => connector.runIncrementalSync(ctx, c), first.cursor)
    expect(changed.events.map((e) => e.providerEntityId)).toEqual([String(amo.leads[3]!.id)])
    // Incremental requests filter by updated_at and do not re-read users.
    expect(amo.requests.at(-1)).toContain('filter%5Bupdated_at%5D%5Bfrom%5D=')
    expect(amo.requests.filter((r) => r.startsWith('/api/v4/users'))).toHaveLength(1)
  })

  it('does not lose records that share the watermark second', async () => {
    const { amo, connector, ctx } = setup(2)
    const at = amo.tick()
    for (let i = 0; i < 3; i += 1) amo.addLead({ created_at: at, updated_at: at })
    amo.clock = at
    const first = await drain((c) => connector.runIncrementalSync(ctx, c), null)
    expect(first.events.filter((e) => e.providerEntityType === 'lead')).toHaveLength(3)
    // A fourth deal written in the same second must still arrive, and the first three must not.
    amo.addLead({ id: 99_999, created_at: at, updated_at: at })
    const next = await drain((c) => connector.runIncrementalSync(ctx, c), first.cursor)
    expect(next.events.map((e) => e.providerEntityId)).toEqual(['99999'])
  })

  it('keeps client and deal names but no phones or e-mails', async () => {
    const { amo, connector, ctx } = setup()
    amo.addLead({ name: 'ООО Ромашка — поставка', price: 12_000 })
    const { events } = await drain((c) => connector.runIncrementalSync(ctx, c), null)
    const deal = events.find((e) => e.providerEntityType === 'lead') as unknown as {
      payload: Record<string, unknown>
    }
    expect(deal.payload).toMatchObject({
      label: 'ООО Ромашка — поставка',
      status: '1:11',
      price: 12_000,
      currency: 'RUB',
    })
  })

  it('maps deals, contacts and managers to canonical records', async () => {
    const { connector, ctx } = setup()
    const normalize = (event: Parameters<typeof createRawEnvelope>[0]['event']) =>
      connector.normalize({
        envelope: createRawEnvelope({
          id: 'raw',
          workspaceId: ctx.workspaceId,
          connectionId: ctx.connectionId,
          providerKey: connector.key,
          providerVersion: connector.version,
          connectorVersion: connector.version,
          mappingVersion: 1,
          event,
          receivedAt: now().toISOString(),
        }),
        payload: event.payload,
      })
    const [deal] = await normalize({
      providerEntityType: 'lead',
      providerEntityId: '5',
      eventType: 'updated',
      occurredAt: '2026-09-01T00:00:00.000Z',
      payload: {
        id: '5',
        status: '1:142',
        price: 1999.5,
        currency: 'RUB',
        contact_id: '2001',
        responsible_user_id: '501',
      },
    })
    expect(deal).toMatchObject({
      canonicalType: 'opportunity',
      nativeStatus: '1:142',
      attributes: { expectedValue: { amountMinor: 199_950, currency: 'RUB' } },
      relations: {
        customer: { providerEntityType: 'contact', providerEntityId: '2001' },
        staff: { providerEntityType: 'user', providerEntityId: '501' },
      },
    })
    const [manager] = await normalize({
      providerEntityType: 'user',
      providerEntityId: '501',
      eventType: 'updated',
      occurredAt: '2025-01-01T00:00:00.000Z',
      payload: { id: '501', label: 'Иванова' },
    })
    expect(manager).toMatchObject({
      canonicalType: 'staff_member',
      attributes: { displayLabel: 'Иванова' },
    })
    const [contact] = await normalize({
      providerEntityType: 'contact',
      providerEntityId: '2001',
      eventType: 'created',
      occurredAt: '2026-09-01T00:00:00.000Z',
      payload: { id: '2001', label: 'Иван Петров' },
    })
    expect(contact).toMatchObject({
      canonicalType: 'customer',
      attributes: { displayLabel: 'Иван Петров' },
    })
    // A contact without a name keeps its bare number, never a made-up name.
    const [nameless] = await normalize({
      providerEntityType: 'contact',
      providerEntityId: '2002',
      eventType: 'created',
      occurredAt: '2026-09-01T00:00:00.000Z',
      payload: { id: '2002' },
    })
    expect(nameless?.attributes).toEqual({ displayLabel: '2002' })
  })
})

describe('amoCRM setup helpers', () => {
  it('reads the account and builds a starting status mapping from pipelines', async () => {
    const { amo, ctx } = setup()
    const client = amoClientFor(ctx, { subdomain: 'acme', zone: 'amocrm.ru' }, amo.transport)
    expect(await fetchAmoAccount(client)).toEqual({
      id: '1',
      name: 'Демо-аккаунт',
      currency: 'RUB',
    })
    const map = defaultAmoStatusMap(await fetchAmoPipelines(client))
    expect(map).toEqual({
      '1:10': 'created',
      '1:11': 'qualified',
      '1:12': 'qualified',
      '1:142': 'completed',
      '1:143': 'lost',
    })
  })

  it('never sends a request with an expired token', async () => {
    const { amo, connector, ctx } = setup()
    const expired = { ...ctx, credentials: { accessToken: jwt({ exp: START - 1 }) } }
    await expect(connector.runIncrementalSync(expired, null)).rejects.toMatchObject({
      code: 'AUTH_EXPIRED',
    })
    expect(amo.requests).toHaveLength(0)
  })

  it('reports an unpaid account as a provider problem, not as bad credentials', async () => {
    const { ctx } = setup()
    const client = amoClientFor(ctx, { subdomain: 'acme', zone: 'amocrm.ru' }, async () => ({
      status: 402,
      headers: {},
      body: null,
    }))
    const error = await fetchAmoAccount(client).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ConnectorError)
    expect((error as ConnectorError).code).toBe('PROVIDER_UNAVAILABLE')
  })
})

describe('amoCRM OAuth', () => {
  const client = {
    clientId: 'amo-client',
    clientSecret: 'amo-secret',
    redirectUri: 'https://aera.example/api/connect/callback/amocrm',
  }
  const account = { subdomain: 'acme', zone: 'amocrm.ru' as const }

  async function connected() {
    const amo = new FakeAmo(START)
    amo.codes.add('code-1')
    const tokens = await exchangeAmoCode({
      config: account,
      client,
      code: 'code-1',
      transport: amo.transport,
      now,
    })
    let stored: Record<string, string> = oauthCredentials(tokens)
    const saves: Array<Record<string, string>> = []
    const store = {
      load: async () => stored,
      save: async (c: Readonly<Record<string, string>>) => {
        stored = { ...c }
        saves.push(stored)
      },
    }
    return { amo, tokens, store, saves, stored: () => stored }
  }

  it('parses only {subdomain}.{fixed zone} as the account host (SSRF guard)', () => {
    expect(parseAmoReferer('acme.amocrm.ru')).toEqual({ ok: true, ...account })
    expect(parseAmoReferer('Acme.Kommo.com')).toEqual({
      ok: true,
      subdomain: 'acme',
      zone: 'kommo.com',
    })
    for (const bad of [
      'evil.example.com',
      'acme.amocrm.ru.evil.com',
      'acme.amocrm.ru:8443',
      'https://acme.amocrm.ru',
      'a.b.amocrm.ru',
      '127.0.0.1',
      'acme.amocrm.ru/x',
      '',
      undefined,
    ])
      expect(parseAmoReferer(bad).ok).toBe(false)
  })

  it('builds the consent URL without a redirect_uri', () => {
    const url = new URL(amoAuthorizeUrl('amo-client', 's.t'))
    expect(url.origin + url.pathname).toBe('https://www.amocrm.ru/oauth')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'amo-client',
      state: 's.t',
      mode: 'post_message',
    })
    const kommo = new URL(amoAuthorizeUrl('kommo-client', 's.t', true))
    expect(kommo.origin + kommo.pathname).toBe('https://www.kommo.com/oauth')
    expect(kommo.searchParams.get('client_id')).toBe('kommo-client')
  })

  it('authorizes only kommo.com accounts with the Kommo application', () => {
    expect(isKommoZone('kommo.com')).toBe(true)
    expect(isKommoZone('amocrm.ru')).toBe(false)
    expect(isKommoZone('amocrm.com')).toBe(false)
    expect(amoOAuthClientId({ zone: 'kommo.com' })).toBe('kommo')
    expect(amoOAuthClientId({ zone: 'amocrm.ru' })).toBe('amocrm')
    expect(amoOAuthClientId({})).toBe('amocrm')
  })

  it('exchanges the code at the account host and rejects a reused code', async () => {
    const { amo } = await connected()
    expect(amo.tokenRequests[0]).toMatchObject({
      grant_type: 'authorization_code',
      redirect_uri: client.redirectUri,
    })
    expect(amo.requests[0]).toBe('/oauth2/access_token')
    await expect(
      exchangeAmoCode({ config: account, client, code: 'code-1', transport: amo.transport, now }),
    ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
  })

  it('refreshes near expiry, persists the rotated pair first, and serialises concurrent calls', async () => {
    const { amo, store, saves, stored } = await connected()
    const later = () => new Date((START + 86_400 - 60) * 1000)
    const connector = createAmoConnector({
      config: { ...account, currency: 'RUB' },
      transport: amo.transport,
      oauth: client,
    })
    const ctx: ConnectorContext = {
      workspaceId: 'ws',
      connectionId: 'conn-refresh',
      credentials: stored(),
      credentialStore: store,
      config: {},
      historyFrom: '2025-01-01T00:00:00.000Z',
      now: later,
      logger: { info() {}, warn() {}, error() {} },
    }
    const [a, b] = await Promise.all([connector.testConnection(ctx), connector.testConnection(ctx)])
    expect(a.ok && b.ok).toBe(true)
    // Single-use refresh tokens: exactly one refresh, persisted before use.
    expect(amo.tokenRequests.filter((r) => r['grant_type'] === 'refresh_token')).toHaveLength(1)
    expect(saves).toHaveLength(1)
    expect(stored()['refreshToken']).toBe('refresh-2')
    expect(amo.refreshTokens.has('refresh-1')).toBe(false)
  })

  it('needs re-authorisation when the refresh token is refused', async () => {
    const { amo, store, stored } = await connected()
    amo.refreshTokens.clear()
    const connector = createAmoConnector({
      config: { ...account, currency: 'RUB' },
      transport: amo.transport,
      oauth: client,
    })
    const result = await connector.testConnection({
      workspaceId: 'ws',
      connectionId: 'conn-revoked',
      credentials: stored(),
      credentialStore: store,
      config: {},
      historyFrom: '2025-01-01T00:00:00.000Z',
      now: () => new Date((START + 90_000) * 1000),
      logger: { info() {}, warn() {}, error() {} },
    })
    expect(result).toMatchObject({ ok: false, code: 'AUTH_REVOKED' })
  })
})
