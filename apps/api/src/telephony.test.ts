import type { AuthSessionDto } from '@aera/contracts'
import type { AeraDatabase } from '@aera/db'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { HttpError, type Env } from './http'
import type { CallAnalysisStore } from './call-analysis'
import { registerMangoCallAnalysisRoutes, upsertMangoConnection } from './mango-call-analysis'
import { mangoSign } from './mango-office'
import { dialableNumber, LiveCallRegistry } from './telephony'
import { registerZadarmaRoutes } from './telephony-zadarma'
import { zadarmaAuthorization, zadarmaHmac } from './zadarma'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const credentials = { apiKey: 'mango-key', apiSalt: 'mango-salt' }

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let mangoCalls: Array<{ url: string; json: Json }>
let callbackResult: number
let ownerEmail: string
let hooks: Hono<Env>
let ownerId: string
let zadarmaCalls: Array<{ url: string; authorization: string }>
const zadarmaKeys = { key: 'zd-key', secret: 'zd-secret' }
const novofonKeys = { ...zadarmaKeys, brand: 'novofon' }

const fakeMango: typeof fetch = async (input, init) => {
  if (/^https:\/\/api\.(zadarma|novofon)\.com\//.test(String(input))) {
    const url = new URL(String(input))
    const authorization = new Headers(init?.headers).get('authorization') ?? ''
    zadarmaCalls.push({ url: String(input), authorization })
    const params = Object.fromEntries(url.searchParams.entries())
    if (authorization !== zadarmaAuthorization(zadarmaKeys, url.pathname, params))
      return Response.json({ status: 'error' }, { status: 401 })
    return Response.json({ status: 'success', balance: 100, currency: 'RUB' })
  }
  const form = new URLSearchParams(String(init?.body ?? ''))
  const json = JSON.parse(form.get('json') ?? '{}') as Json
  expect(form.get('sign')).toBe(
    mangoSign(credentials.apiKey, form.get('json') ?? '', credentials.apiSalt),
  )
  const url = String(input)
  mangoCalls.push({ url, json })
  if (url.endsWith('/vpbx/config/users/request'))
    return Response.json({
      users: [
        { general: { name: 'Менеджер', email: ownerEmail }, telephony: { extension: '101' } },
        { general: { name: 'Другой', email: 'x@y.ru' }, telephony: { extension: '102' } },
      ],
    })
  if (url.endsWith('/vpbx/commands/callback')) return Response.json({ result: callbackResult })
  return new Response('not found', { status: 404 })
}

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

async function connectMango() {
  const connection = await upsertMangoConnection({
    runtime: ctx.runtime,
    workspaceId: DEMO_WORKSPACE_ID,
    actorId: 'test',
    name: 'MANGO OFFICE',
    apiKey: credentials.apiKey,
    apiSalt: credentials.apiSalt,
    now: new Date('2026-11-11T12:00:00.000Z'),
  })
  hooks = new Hono<Env>().basePath('/v1')
  registerMangoCallAnalysisRoutes(hooks, {
    auth: ctx.auth,
    runtime: ctx.runtime,
    db: {} as AeraDatabase,
    callAnalysis: {} as CallAnalysisStore,
    live: ctx.liveCalls,
  })
  return connection.id
}

function notify(connectionId: string, event: Json) {
  const json = JSON.stringify(event)
  return hooks.request(`/v1/webhooks/mango/${DEMO_WORKSPACE_ID}/${connectionId}/events/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      vpbx_api_key: credentials.apiKey,
      sign: mangoSign(credentials.apiKey, json, credentials.apiSalt),
      json,
    }).toString(),
  })
}

beforeEach(async () => {
  mangoCalls = []
  zadarmaCalls = []
  callbackResult = 1000
  ctx = await bootstrapDemoApi({
    now: () => new Date('2026-11-11T12:00:00.000Z'),
    telephonyFetch: fakeMango,
  })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  const dto = (await session.json()) as AuthSessionDto
  owner = dto.accessToken
  ownerEmail = dto.user.email.toLowerCase()
  ownerId = dto.user.id
})

describe('telephony', () => {
  it('normalises Russian numbers for dialing', () => {
    expect(dialableNumber('8 (916) 123-45-67')).toBe('79161234567')
    expect(dialableNumber('+7 916 123 45 67')).toBe('79161234567')
    expect(dialableNumber('9161234567')).toBe('79161234567')
    expect(dialableNumber('12345')).toBeNull()
  })

  it('reports no telephony until MANGO is connected', async () => {
    expect((await call('GET', '/telephony/me')).body).toEqual({ connected: false, extension: null })
    const refused = await call('POST', '/telephony/call', { to: '+79161234567' })
    expect(refused.status).toBe(409)
    expect(refused.body.error?.code ?? refused.body.code).toBe('TELEPHONY_NOT_CONNECTED')
  })

  it('calls through MANGO from the extension matched by e-mail, or a saved one', async () => {
    await connectMango()
    expect((await call('GET', '/telephony/me')).body).toEqual({
      connected: true,
      provider: 'mango',
      extension: '101',
    })
    const placed = await call('POST', '/telephony/call', { to: '8 916 123-45-67' })
    expect(placed.status).toBe(202)
    const callback = mangoCalls.find((item) => item.url.endsWith('/commands/callback'))
    expect(callback?.json).toMatchObject({ from: { extension: '101' }, to_number: '79161234567' })
    expect(String(callback?.json['command_id'])).toMatch(/^aera_/)

    const team = await call('GET', '/telephony/extensions')
    expect(team.body.employees).toEqual([
      { name: 'Менеджер', extension: '101' },
      { name: 'Другой', extension: '102' },
    ])
    const me = team.body.members[0] as Json
    expect(me.source).toBe('email')
    expect(
      (await call('PUT', `/telephony/extensions/${me.userId}`, { extension: '1a' })).status,
    ).toBe(400)
    expect(
      (await call('PUT', `/telephony/extensions/${me.userId}`, { extension: '205' })).status,
    ).toBe(200)
    await call('POST', '/telephony/call', { to: '+79161234567' })
    expect(
      mangoCalls.filter((item) => item.url.endsWith('/commands/callback')).at(-1)?.json,
    ).toMatchObject({ from: { extension: '205' } })

    callbackResult = 3100
    const rejected = await call('POST', '/telephony/call', { to: '+79161234567' })
    expect(rejected.status).toBe(502)
    expect(JSON.stringify(rejected.body)).toContain('MANGO_CALL_REJECTED')
    expect((await call('POST', '/telephony/call', { to: '12' })).status).toBe(400)
  })

  it('pops up the client card while an incoming call rings on my extension', async () => {
    const connectionId = await connectMango()
    const contact = await call('POST', '/crm/contacts', {
      firstName: 'Ирина',
      lastName: 'Смирнова',
      phone: '+79165551234',
    })
    expect(contact.status).toBe(201)

    const base = {
      entry_id: 'entry-1',
      call_id: 'call-1',
      timestamp: 1794398400,
      from: { number: '79165551234' },
      to: { extension: '101', number: '74950000000' },
      location: 'abonent',
    }
    expect((await notify(connectionId, { ...base, seq: 1, call_state: 'Appeared' })).status).toBe(
      202,
    )
    const live = await call('GET', '/telephony/live')
    expect(live.body.calls).toHaveLength(1)
    expect(live.body.calls[0]).toMatchObject({
      direction: 'inbound',
      state: 'ringing',
      number: '79165551234',
      contact: { name: 'Ирина Смирнова' },
    })

    // Out-of-order older event does not resurrect or rewind the call.
    await notify(connectionId, { ...base, seq: 3, call_state: 'Disconnected' })
    await notify(connectionId, { ...base, seq: 2, call_state: 'Connected' })
    expect((await call('GET', '/telephony/live')).body.calls).toHaveLength(0)

    // Another employee's call is not mine.
    await notify(connectionId, {
      ...base,
      call_id: 'call-2',
      seq: 1,
      call_state: 'Appeared',
      to: { extension: '102' },
    })
    expect((await call('GET', '/telephony/live')).body.calls).toHaveLength(0)

    // Forged signature is refused.
    const json = JSON.stringify({ ...base, call_id: 'call-3', seq: 1, call_state: 'Appeared' })
    const forged = await hooks.request(
      `/v1/webhooks/mango/${DEMO_WORKSPACE_ID}/${connectionId}/events/call`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          vpbx_api_key: credentials.apiKey,
          sign: 'a'.repeat(64),
          json,
        }).toString(),
      },
    )
    expect(forged.status).toBe(401)
  })

  it('works through Zadarma as the second PBX: connect, call, pop-up and call log', async () => {
    const zd = new Hono<Env>().basePath('/v1')
    zd.onError((error) =>
      Response.json({}, { status: error instanceof HttpError ? error.status : 500 }),
    )
    registerZadarmaRoutes(zd, {
      auth: ctx.auth,
      runtime: ctx.runtime,
      fetcher: fakeMango,
      publicBaseUrl: 'https://api.example.test',
      live: ctx.liveCalls,
      now: () => new Date('2026-11-11T12:00:00.000Z'),
    })
    const put = (body: Json) =>
      zd.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/telephony/zadarma`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await put({ key: 'zd-key', secret: 'wrong' })).status).toBe(422)
    expect((await put({ ...zadarmaKeys, brand: 'other' })).status).toBe(400)
    const connected = await put(novofonKeys)
    expect(connected.status).toBe(201)
    const info = (await connected.json()) as Json
    expect(info.webhookUrl).toBe(
      `https://api.example.test/v1/webhooks/zadarma/${DEMO_WORKSPACE_ID}/${info.connectionId}`,
    )
    expect(JSON.stringify(info)).not.toContain('zd-secret')

    // Zadarma has no employee e-mails: the extension is set by hand.
    expect((await call('GET', '/telephony/me')).body).toEqual({
      connected: true,
      provider: 'zadarma',
      extension: null,
    })
    await call('PUT', `/telephony/extensions/${ownerId}`, { extension: '101' })
    const dialed = await call('POST', '/telephony/call', { to: '8 (916) 555-12-34' })
    expect(dialed.status).toBe(202)
    const callback = new URL(zadarmaCalls.at(-1)?.url ?? '')
    expect(callback.host).toBe('api.novofon.com')
    expect(info.displayName).toBe('Новофон')
    expect(callback.pathname).toBe('/v1/request/callback/')
    expect(Object.fromEntries(callback.searchParams)).toEqual({ from: '101', to: '79165551234' })

    const hook = `/v1/webhooks/zadarma/${DEMO_WORKSPACE_ID}/${info.connectionId}`
    expect(await (await zd.request(`${hook}?zd_echo=abc123`)).text()).toBe('abc123')
    const notify = (fields: Record<string, string>, signed: string[], forge = false) =>
      zd.request(hook, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          signature: forge
            ? 'forged'
            : zadarmaHmac(signed.map((k) => fields[k] ?? '').join(''), 'zd-secret'),
        },
        body: new URLSearchParams(fields).toString(),
      })
    await call('POST', '/crm/contacts', { firstName: 'Ирина', phone: '+79165551234' })
    const inbound = {
      pbx_call_id: 'in_1',
      caller_id: '79165551234',
      called_did: '74950000000',
      call_start: '2026-11-11 14:59:30',
      internal: '101',
    }
    const ring = await notify({ event: 'NOTIFY_INTERNAL', ...inbound }, [
      'caller_id',
      'called_did',
      'call_start',
    ])
    expect(ring.status).toBe(200)
    const live = await call('GET', '/telephony/live')
    expect(live.body.calls[0]).toMatchObject({
      direction: 'inbound',
      state: 'ringing',
      number: '79165551234',
      contact: { name: 'Ирина' },
    })
    expect(
      (await notify({ event: 'NOTIFY_INTERNAL', ...inbound }, ['caller_id'], true)).status,
    ).toBe(401)
    const end = {
      event: 'NOTIFY_END',
      ...inbound,
      duration: '75',
      disposition: 'answered',
    }
    const ended = await notify(end, ['caller_id', 'called_did', 'call_start'])
    expect(await ended.json()).toEqual({ accepted: true, logged: true })
    const again = await notify(end, ['caller_id', 'called_did', 'call_start'])
    expect(await again.json()).toEqual({ accepted: true, logged: false })
    expect((await call('GET', '/telephony/live')).body.calls).toHaveLength(0)
  })

  it('forgets stale calls', () => {
    let clock = 0
    const registry = new LiveCallRegistry(() => clock)
    registry.record('ws', {
      entryId: 'e',
      callId: 'c',
      state: 'ringing',
      direction: 'inbound',
      extension: '1',
      externalNumber: '7',
      seq: 1,
      at: new Date(0).toISOString(),
    })
    expect(registry.forExtension('ws', '1')).toHaveLength(1)
    clock = 3 * 60 * 60 * 1000
    expect(registry.forExtension('ws', '1')).toHaveLength(0)
  })
})
