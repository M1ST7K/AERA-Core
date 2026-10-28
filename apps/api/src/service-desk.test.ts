import type { AuthSessionDto } from '@aera/contracts'
import { createPgliteDb, type PgliteDb } from '@aera/db'
import { DEFAULT_SLA_TARGETS } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { bootstrapProductionApi, type ProductionApiConfig } from './bootstrap'

const CONFIG: ProductionApiConfig = {
  databaseUrl: 'postgres://unused',
  credentialsKeyBase64: Buffer.alloc(32, 7).toString('base64'),
  corsOrigins: [],
  auth: { provider: 'password', registrationOpen: true },
  restEgress: { allowlist: [] },
}
const START = Date.parse('2026-10-22T09:00:00.000Z')
let clock = START
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
const users: Record<'owner' | 'member' | 'outsider', { token: string; id: string }> = {} as never
const WS = 'ws_service'
const OTHER_WS = 'ws_service_other'

/** Parsed JSON; the assertions below check its shape. */
type Json = ReturnType<typeof JSON.parse>
type Response = { status: number; body: Json }
type Row = { id: string; number: number }

const call = async (
  who: keyof typeof users,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> => {
  const response = await api.app.request(`/v1${path}`, {
    method: init.method ?? 'GET',
    headers: {
      authorization: `Bearer ${users[who].token}`,
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const desk = (who: keyof typeof users, path: string, init?: Parameters<typeof call>[2]) =>
  call(who, `/workspaces/${WS}/service${path}`, init)

const emails: Record<keyof typeof users, string> = {
  owner: 'owner@service.example',
  member: 'member@service.example',
  outsider: 'outsider@service.example',
}

async function login(email: string) {
  const credentials = { email, password: 'long enough password' }
  const login = await api.app.request('/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(credentials),
  })
  const session = (await login.json()) as AuthSessionDto
  return { token: session.accessToken, id: session.user.id }
}

async function signUp(email: string, displayName: string) {
  await api.app.request('/v1/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'long enough password', displayName }),
  })
  return login(email)
}

/** Moves the clock; access tokens are short-lived, so everyone signs in again. */
async function advanceTo(at: number) {
  clock = at
  for (const who of Object.keys(emails) as (keyof typeof users)[])
    users[who] = await login(emails[who])
}

const workspace = (id: string) =>
  ({
    id,
    name: id,
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  }) as never

beforeAll(async () => {
  pg = await createPgliteDb()
  api = await bootstrapProductionApi(CONFIG, {
    database: pg,
    scrypt: { N: 2 ** 10, r: 8, p: 1 },
    now: () => new Date(clock),
  })
  users.owner = await signUp('owner@service.example', 'Ольга')
  users.member = await signUp('member@service.example', 'Михаил')
  users.outsider = await signUp('outsider@service.example', 'Чужой')
  await api.runtime.store.createOwnedWorkspace(workspace(WS), users.owner.id)
  await api.runtime.store.createOwnedWorkspace(workspace(OTHER_WS), users.outsider.id)
  const added = await call('owner', `/workspaces/${WS}/members`, {
    method: 'POST',
    body: { email: 'member@service.example', role: 'member' },
  })
  expect(added.status).toBeLessThan(300)
})

afterAll(async () => {
  await api.close()
})

describe('service desk API', () => {
  let policyId: string

  it('starts empty and honest: no tickets, no SLA, unknown median', async () => {
    const summary = await desk('owner', '/summary')
    expect(summary.status).toBe(200)
    expect(summary.body).toMatchObject({
      open: 0,
      unassigned: 0,
      breached: 0,
      atRisk: 0,
      medianFirstResponseMinutes: null,
      sampleSize: 0,
      slaConfigured: false,
    })
    expect((await desk('owner', '/tickets')).body).toEqual({ items: [], nextCursor: null })
  })

  it('lets only managers define SLA policies and validates the targets', async () => {
    expect(
      (
        await desk('member', '/sla-policies', {
          method: 'POST',
          body: { name: 'Стандарт', targets: DEFAULT_SLA_TARGETS },
        })
      ).status,
    ).toBe(403)
    const broken = await desk('owner', '/sla-policies', {
      method: 'POST',
      body: {
        name: 'Сломанный',
        targets: {
          ...DEFAULT_SLA_TARGETS,
          urgent: { firstResponseMinutes: 60, resolutionMinutes: 30 },
        },
      },
    })
    expect(broken.status).toBe(400)
    expect(broken.body.error.fields).toEqual({
      'targets.urgent.resolutionMinutes': 'BEFORE_FIRST_RESPONSE',
    })
    const created = await desk('owner', '/sla-policies', {
      method: 'POST',
      body: { name: 'Стандарт', targets: DEFAULT_SLA_TARGETS },
    })
    expect(created.status).toBe(201)
    expect(created.body.policy).toMatchObject({ isDefault: true, hours: 'calendar', version: 1 })
    policyId = created.body.policy.id
    const listed = await desk('member', '/sla-policies')
    expect(listed.body.items).toHaveLength(1)
    expect(listed.body.limitations).toEqual(['calendar_hours', 'no_pause_on_pending'])
  })

  it('creates tickets with SLA deadlines, numbers and idempotency', async () => {
    const first = await desk('owner', '/tickets', {
      method: 'POST',
      headers: { 'idempotency-key': 'form-42' },
      body: { subject: '  Не приходит   чек ', priority: 'urgent', channel: 'email' },
    })
    expect(first.status).toBe(201)
    expect(first.body.ticket).toMatchObject({
      number: 1001,
      subject: 'Не приходит чек',
      status: 'new',
      priority: 'urgent',
      channel: 'email',
      assignee: null,
      createdBy: { displayName: 'Ольга' },
      sla: {
        policyId,
        policyName: 'Стандарт',
        firstResponse: { dueAt: '2026-10-22T10:00:00.000Z', state: 'running', completedAt: null },
        resolution: { dueAt: '2026-10-22T17:00:00.000Z', state: 'running' },
      },
      version: 1,
    })
    const repeat = await desk('owner', '/tickets', {
      method: 'POST',
      headers: { 'idempotency-key': 'form-42' },
      body: { subject: 'Не приходит чек', priority: 'urgent' },
    })
    expect(repeat.status).toBe(200)
    expect(repeat.body.ticket.id).toBe(first.body.ticket.id)

    const second = await desk('member', '/tickets', {
      method: 'POST',
      body: {
        subject: 'Вопрос по тарифу',
        assigneeUserId: users.member.id,
        tags: ['тариф', 'тариф'],
      },
    })
    expect(second.body.ticket).toMatchObject({
      number: 1002,
      status: 'open',
      assignee: { userId: users.member.id, displayName: 'Михаил' },
      tags: ['тариф'],
    })
    expect(
      (
        await desk('member', '/tickets', {
          method: 'POST',
          body: { subject: 'Чужое', assigneeUserId: users.owner.id },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await desk('owner', '/tickets', {
          method: 'POST',
          body: { subject: 'Посторонний', assigneeUserId: users.outsider.id },
        })
      ).body.error.fields,
    ).toEqual({ assigneeUserId: 'NOT_A_MEMBER' })
    expect(
      (await desk('owner', '/tickets', { method: 'POST', body: { subject: '   ' } })).status,
    ).toBe(400)
  })

  it('enforces who may work on a ticket and detects stale versions', async () => {
    const list = await desk('owner', '/tickets?sort=created_desc')
    const urgent = list.body.items.find((item: { number: number }) => item.number === 1001)
    const assigned = await desk('owner', `/tickets/${urgent.id}`, {
      method: 'PATCH',
      body: { version: urgent.version, assigneeUserId: users.owner.id },
    })
    expect(assigned.status).toBe(200)
    expect(assigned.body.ticket).toMatchObject({ status: 'open', version: 2 })

    const stale = await desk('owner', `/tickets/${urgent.id}`, {
      method: 'PATCH',
      body: { version: 1, priority: 'low' },
    })
    expect(stale.status).toBe(409)
    expect(stale.body.error).toMatchObject({ code: 'VERSION_CONFLICT', fields: { version: '2' } })

    expect(
      (
        await desk('member', `/tickets/${urgent.id}`, {
          method: 'PATCH',
          body: { version: 2, status: 'solved' },
        })
      ).status,
    ).toBe(403)
    const detail = await desk('member', `/tickets/${urgent.id}`)
    expect(detail.body.permissions).toEqual({ canWork: false, canAssignOthers: false })
    const comment = await desk('member', `/tickets/${urgent.id}/events`, {
      method: 'POST',
      body: { kind: 'comment', body: 'Проверю платёжный шлюз' },
    })
    expect(comment.status).toBe(201)
    expect(
      (
        await desk('member', `/tickets/${urgent.id}/events`, {
          method: 'POST',
          body: { kind: 'response_logged', body: 'Мы разбираемся' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await desk('owner', `/tickets/${urgent.id}`, {
          method: 'PATCH',
          body: { version: 3, contactId: 'ct_1' },
        })
      ).body.error.fields,
    ).toEqual({ contactId: 'UNSUPPORTED' })
  })

  it('tracks the SLA clocks through a reply, a priority change and solving', async () => {
    const list = await desk('owner', '/tickets?assignee=me')
    expect(list.body.items).toHaveLength(1)
    const ticket = list.body.items[0]
    await advanceTo(START + 50 * 60_000)
    expect((await desk('owner', '/tickets?sla=at_risk')).body.items.map((t: Row) => t.id)).toEqual([
      ticket.id,
    ])
    const reply = await desk('owner', `/tickets/${ticket.id}/events`, {
      method: 'POST',
      body: { kind: 'response_logged', body: 'Чек отправлен повторно' },
    })
    expect(reply.body.ticket.sla.firstResponse).toMatchObject({
      state: 'met',
      completedAt: '2026-10-22T09:50:00.000Z',
    })
    expect(reply.body.ticket.firstRespondedAt).toBe('2026-10-22T09:50:00.000Z')

    const lowered = await desk('owner', `/tickets/${ticket.id}`, {
      method: 'PATCH',
      body: { version: reply.body.ticket.version, priority: 'normal' },
    })
    expect(lowered.body.ticket.sla.resolution.dueAt).toBe('2026-10-25T09:00:00.000Z')

    await advanceTo(START + 4 * 86_400_000)
    const breached = await desk('owner', '/tickets?sla=breached')
    // Both open tickets are past their deadlines now: the urgent one and the unanswered 1002.
    expect(breached.body.items.map((t: Row) => t.number).sort()).toEqual([1001, 1002])
    expect((await desk('owner', '/summary')).body).toMatchObject({
      open: 2,
      unassigned: 0,
      breached: 2,
      medianFirstResponseMinutes: 50,
      sampleSize: 1,
      slaConfigured: true,
    })

    const solved = await desk('owner', `/tickets/${ticket.id}`, {
      method: 'PATCH',
      body: { version: lowered.body.ticket.version, status: 'solved' },
    })
    expect(solved.body.ticket.sla.resolution.state).toBe('missed')
    expect(solved.body.ticket.solvedAt).toBe('2026-10-26T09:00:00.000Z')

    const detail = await desk('owner', `/tickets/${ticket.id}`)
    expect(detail.body.events.map((event: { kind: string }) => event.kind)).toEqual([
      'created',
      'assigned',
      'comment',
      'response_logged',
      'priority_changed',
      'status_changed',
    ])
    expect(detail.body.events[3]).toMatchObject({
      actor: { displayName: 'Ольга' },
      origin: 'user',
      body: 'Чек отправлен повторно',
    })
    expect(detail.body.events[5].data).toEqual({ before: 'open', after: 'solved' })

    const closed = await desk('owner', `/tickets/${ticket.id}`, {
      method: 'PATCH',
      body: { version: solved.body.ticket.version, status: 'closed' },
    })
    expect(closed.body.ticket.closedAt).toBe('2026-10-26T09:00:00.000Z')
    // Reopening a closed ticket is a manager decision.
    const own = (await desk('member', '/tickets?assignee=me')).body.items[0]
    const memberClosed = await desk('member', `/tickets/${own.id}`, {
      method: 'PATCH',
      body: { version: own.version, status: 'closed' },
    })
    expect(memberClosed.status).toBe(200)
    expect(
      (
        await desk('member', `/tickets/${own.id}`, {
          method: 'PATCH',
          body: { version: memberClosed.body.ticket.version, status: 'open' },
        })
      ).status,
    ).toBe(403)
  })

  it('pages through tickets with a stable cursor and filters', async () => {
    for (let index = 0; index < 5; index += 1) {
      await advanceTo(clock + 60_000)
      await desk('owner', '/tickets', { method: 'POST', body: { subject: `Поток ${index}` } })
    }
    const seen: number[] = []
    let cursor: string | null = null
    do {
      const page: Response = await desk(
        'owner',
        `/tickets?limit=2&sort=created_desc${cursor ? `&cursor=${cursor}` : ''}`,
      )
      seen.push(...page.body.items.map((item: { number: number }) => item.number))
      cursor = page.body.nextCursor
    } while (cursor)
    // 1001 and 1002 share a creation instant; the id breaks the tie, so only the set is fixed.
    expect(seen.slice(0, 5)).toEqual([1007, 1006, 1005, 1004, 1003])
    expect(new Set(seen)).toEqual(new Set([1001, 1002, 1003, 1004, 1005, 1006, 1007]))

    const due: number[] = []
    cursor = null
    do {
      const page: Response = await desk(
        'owner',
        `/tickets?limit=3&sort=due_asc${cursor ? `&cursor=${cursor}` : ''}`,
      )
      due.push(...page.body.items.map((item: { number: number }) => item.number))
      cursor = page.body.nextCursor
    } while (cursor)
    expect(new Set(due).size).toBe(7)
    // 1001 (lowered to normal) and 1002 share the earliest deadline, then the five new ones.
    expect(due.slice(0, 2).sort()).toEqual([1001, 1002])
    expect(due.slice(2)).toEqual([1003, 1004, 1005, 1006, 1007])

    expect(
      (await desk('owner', '/tickets?status=closed')).body.items.map((t: Row) => t.number).sort(),
    ).toEqual([1001, 1002])
    expect(
      (await desk('owner', '/tickets?q=%231004')).body.items.map((t: Row) => t.number),
    ).toEqual([1004])
    expect(
      (await desk('owner', '/tickets?q=поток 4')).body.items.map((t: Row) => t.number),
    ).toEqual([1007])
    expect((await desk('owner', '/tickets?assignee=unassigned')).body.items).toHaveLength(5)
    expect((await desk('owner', '/tickets?status=lost')).status).toBe(400)
    expect((await desk('owner', '/tickets?limit=500')).status).toBe(400)
  })

  it('keeps workspaces apart', async () => {
    const mine = (await desk('owner', '/tickets?limit=1')).body.items[0]
    expect((await desk('outsider', '/tickets')).status).toBe(404)
    expect(
      (await call('outsider', `/workspaces/${OTHER_WS}/service/tickets/${mine.id}`)).status,
    ).toBe(404)
    expect(
      (
        await call('outsider', `/workspaces/${OTHER_WS}/service/tickets/${mine.id}`, {
          method: 'PATCH',
          body: { version: mine.version, status: 'closed' },
        })
      ).status,
    ).toBe(404)
    expect((await call('outsider', `/workspaces/${OTHER_WS}/service/tickets`)).body.items).toEqual(
      [],
    )
    expect(
      (await desk('owner', '/tickets', { method: 'GET', headers: { authorization: '' } })).status,
    ).toBe(401)
  })

  it('is the only ticket model: lifecycle analytics and feedback read the help desk', async () => {
    const lifecycle = (path: string, init?: Parameters<typeof call>[2]) =>
      call('owner', `/workspaces/${WS}/customer-lifecycle${path}`, init)
    const analytics = await lifecycle('/analytics')
    expect(analytics.status).toBe(200)
    const counts = (await desk('owner', '/summary')).body
    expect(analytics.body.service.openTickets).toEqual({
      value: counts.open,
      availability: 'available',
    })
    expect(analytics.body.service.breachedSla).toEqual({
      value: counts.breached,
      availability: 'available',
    })

    expect(
      (
        await lifecycle('/tickets', {
          method: 'POST',
          body: { subject: 'Старый путь', channel: 'email', customerId: 'customer' },
        })
      ).status,
    ).toBe(404)
    expect(
      (
        await lifecycle('/feedback', {
          method: 'POST',
          body: { kind: 'csat', score: 5, ticketId: 'tkt_missing' },
        })
      ).status,
    ).toBe(404)
    const ticket = (await desk('owner', '/tickets?limit=1')).body.items[0]
    const scored = await lifecycle('/feedback', {
      method: 'POST',
      body: { kind: 'csat', score: 5, ticketId: ticket.id },
    })
    expect(scored.status).toBe(201)
    expect(scored.body.ticketId).toBe(ticket.id)
  })
})
