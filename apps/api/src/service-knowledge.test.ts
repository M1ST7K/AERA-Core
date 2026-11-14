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
const START = Date.parse('2026-11-16T07:00:00.000Z') // Monday 10:00 Moscow
let clock = START
let pg: { db: PgliteDb; close: () => Promise<void> }
let api: Awaited<ReturnType<typeof bootstrapProductionApi>>
const users: Record<'owner' | 'member' | 'outsider', { token: string; id: string }> = {} as never
const WS = 'ws_service_kb'
const OTHER_WS = 'ws_service_kb_other'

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
  owner: 'owner@kb.example',
  member: 'member@kb.example',
  outsider: 'outsider@kb.example',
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
  users.owner = await signUp('owner@kb.example', 'Ольга')
  users.member = await signUp('member@kb.example', 'Михаил')
  users.outsider = await signUp('outsider@kb.example', 'Чужой')
  await api.runtime.store.createOwnedWorkspace(workspace(WS), users.owner.id)
  await api.runtime.store.createOwnedWorkspace(workspace(OTHER_WS), users.outsider.id)
  const added = await call('owner', `/workspaces/${WS}/members`, {
    method: 'POST',
    body: { email: 'member@kb.example', role: 'member' },
  })
  expect(added.status).toBeLessThan(300)
}, 120_000)

afterAll(async () => {
  await api.close()
})

const pub = async (
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> => {
  const response = await api.app.request(`/v1${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'x-real-ip': '203.0.113.7',
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

const HOUR = 3_600_000

describe('service SLA v2: business hours and pause', () => {
  let ticket: Row & { version: number }

  it('counts deadlines in working hours of the workspace time zone', async () => {
    const created = await desk('owner', '/sla-policies', {
      method: 'POST',
      body: {
        name: 'Рабочие часы',
        targets: {
          ...DEFAULT_SLA_TARGETS,
          normal: { firstResponseMinutes: 8 * 60, resolutionMinutes: 16 * 60 },
        },
        hours: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18 },
        pauseOnPending: true,
      },
    })
    expect(created.status).toBe(201)
    expect(created.body.policy).toMatchObject({
      hours: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18 },
      pausesOnPending: true,
    })
    const bad = await desk('owner', '/sla-policies', {
      method: 'POST',
      body: {
        name: 'X',
        targets: DEFAULT_SLA_TARGETS,
        hours: { days: [8], startHour: 9, endHour: 18 },
      },
    })
    expect(bad.status).toBe(400)
    // Monday 10:00 Moscow + 8 working hours = Monday 18:00; + 16 = Tuesday 17:00.
    const made = await desk('owner', '/tickets', {
      method: 'POST',
      body: { subject: 'Не работает оплата картой' },
    })
    expect(made.status).toBe(201)
    expect(made.body.ticket.sla.firstResponse.dueAt).toBe('2026-11-16T15:00:00.000Z')
    expect(made.body.ticket.sla.resolution.dueAt).toBe('2026-11-17T14:00:00.000Z')
    expect(made.body.ticket.sla.businessHours).toBe(true)
    ticket = made.body.ticket
  })

  it('pauses while waiting on the customer and moves deadlines after', async () => {
    const waiting = await desk('owner', `/tickets/${ticket.id}`, {
      method: 'PATCH',
      body: { version: ticket.version, status: 'pending' },
    })
    expect(waiting.status).toBe(200)
    expect(waiting.body.ticket.sla.resolution.state).toBe('paused')
    expect(waiting.body.ticket.sla.pausedAt).toBe(new Date(START).toISOString())
    // Long past the old deadline, the paused ticket is not counted as breached.
    await advanceTo(START + 33 * HOUR)
    expect((await desk('owner', '/summary')).body.breached).toBe(0)
    expect((await desk('owner', '/tickets?sla=breached')).body.items).toHaveLength(0)
    // Resumed on Tuesday 19:00 Moscow (after hours): Monday 10–18 + Tuesday 9–18 = 17 working hours.
    const resumed = await desk('owner', `/tickets/${ticket.id}`, {
      method: 'PATCH',
      body: { version: waiting.body.ticket.version, status: 'open' },
    })
    expect(resumed.body.ticket.sla.pausedAt).toBeNull()
    expect(resumed.body.ticket.sla.pausedMinutes).toBe(17 * 60)
    expect(resumed.body.ticket.sla.resolution.state).toBe('running')
    // 16 + 17 = 33 working hours from Monday 10:00 → Thursday 16:00 Moscow.
    expect(resumed.body.ticket.sla.resolution.dueAt).toBe('2026-11-19T13:00:00.000Z')
  })

  it('reports SLA attainment, medians and per-agent load', async () => {
    const report = await desk('owner', '/reports/sla?days=7')
    expect(report.status).toBe(200)
    expect(report.body).toMatchObject({ created: 1, open: 1, withSla: 1, slaConfigured: true })
    expect(report.body.firstResponse).toMatchObject({ met: 0, missed: 0, attainment: null })
    expect(report.body.daily).toHaveLength(7)
    expect(report.body.byAssignee[0]).toMatchObject({ assigneeUserId: null, created: 1 })
    expect((await desk('owner', '/reports/sla?days=5')).status).toBe(400)
  })
})

describe('knowledge base and help center', () => {
  let articleId: string
  let version: number
  let key: string

  it('keeps categories and articles; only managers change categories', async () => {
    expect(
      (await desk('member', '/kb/categories', { method: 'POST', body: { name: 'Оплата' } })).status,
    ).toBe(403)
    const category = await desk('owner', '/kb/categories', {
      method: 'POST',
      body: { name: 'Оплата', description: 'Карты, счета и чеки' },
    })
    expect(category.status).toBe(201)
    const article = await desk('member', '/kb/articles', {
      method: 'POST',
      body: {
        title: 'Как оплатить картой',
        summary: 'Шаги оплаты банковской картой',
        body: 'Откройте счёт и нажмите «Оплатить картой». Если оплата не проходит, проверьте лимиты.',
        keywords: ['карта', 'оплата'],
        categoryId: category.body.category.id,
      },
    })
    expect(article.status).toBe(201)
    expect(article.body.article).toMatchObject({
      slug: 'kak-oplatit-kartoy',
      status: 'draft',
      views: 0,
    })
    articleId = article.body.article.id
    version = article.body.article.version
    const twin = await desk('member', '/kb/articles', {
      method: 'POST',
      body: { title: 'Как оплатить картой' },
    })
    expect(twin.body.article.slug).toBe('kak-oplatit-kartoy-2')
    const published = await desk('member', `/kb/articles/${articleId}`, {
      method: 'PATCH',
      body: { version, status: 'published' },
    })
    expect(published.status).toBe(200)
    expect(published.body.article.publishedAt).not.toBeNull()
    version = published.body.article.version
    const stale = await desk('member', `/kb/articles/${articleId}`, {
      method: 'PATCH',
      body: { version: 1, title: 'X' },
    })
    expect(stale.status).toBe(409)
    const list = await desk('member', '/kb?q=оплатой картой')
    expect(list.body.articles[0].id).toBe(articleId)
    expect(list.body.totals).toMatchObject({ articles: 2, published: 1, drafts: 1 })
  })

  it('suggests articles for a ticket', async () => {
    const created = await desk('owner', '/tickets', {
      method: 'POST',
      body: { subject: 'Не проходит оплата картой', description: 'Клиент жалуется' },
    })
    const suggested = await desk('owner', `/tickets/${created.body.ticket.id}/suggested-articles`)
    expect(suggested.body.items.map((item: { id: string }) => item.id)).toEqual([articleId])
  })

  it('publishes a help center by a random key; drafts stay hidden', async () => {
    const off = await desk('owner', '/kb/help-center', { method: 'PUT', body: { enabled: false } })
    key = off.body.helpCenter.publicKey
    expect((await pub(`/public/help/${key}`)).status).toBe(404)
    await desk('owner', '/kb/help-center', {
      method: 'PUT',
      body: { enabled: true, title: 'Помощь клиентам' },
    })
    const home = await pub(`/public/help/${key}`)
    expect(home.status).toBe(200)
    expect(home.body.title).toBe('Помощь клиентам')
    expect(home.body.articles).toHaveLength(1)
    expect(JSON.stringify(home.body)).not.toContain(WS)
    const read = await pub(`/public/help/${key}/articles/kak-oplatit-kartoy`)
    expect(read.status).toBe(200)
    expect(read.body.article.body).toContain('Оплатить картой')
    expect((await pub(`/public/help/${key}/articles/kak-oplatit-kartoy-2`)).status).toBe(404)
    expect(
      (
        await pub(`/public/help/${key}/articles/kak-oplatit-kartoy/vote`, {
          method: 'POST',
          body: { helpful: true },
        })
      ).status,
    ).toBe(200)
    const stats = await desk('owner', `/kb/articles/${articleId}`)
    expect(stats.body.article).toMatchObject({ views: 1, helpfulYes: 1, helpfulShare: 100 })
    const rotated = await desk('owner', '/kb/help-center', {
      method: 'PUT',
      body: { enabled: true, rotateKey: true },
    })
    expect(rotated.body.helpCenter.publicKey).not.toBe(key)
    expect((await pub(`/public/help/${key}`)).status).toBe(404)
  })

  it('does not leak into another workspace', async () => {
    const foreign = await call('outsider', `/workspaces/${WS}/service/kb`)
    expect(foreign.status).toBe(404)
  })
})

describe('NPS and CSAT surveys', () => {
  it('answers a link once and opens a follow-up ticket for a low score', async () => {
    const link = await desk('member', '/surveys/links', {
      method: 'POST',
      body: { kind: 'nps', recipient: 'ООО Ромашка' },
    })
    expect(link.status).toBe(201)
    const page = await pub(`/public/surveys/${link.body.token}`)
    expect(page.body).toMatchObject({ kind: 'nps', answered: false, expired: false, company: WS })
    expect(
      (await pub(`/public/surveys/${link.body.token}`, { method: 'POST', body: { score: 11 } }))
        .status,
    ).toBe(400)
    const answer = await pub(`/public/surveys/${link.body.token}`, {
      method: 'POST',
      body: { score: 3, comment: 'Долго отвечали' },
    })
    expect(answer.status).toBe(201)
    expect(
      (await pub(`/public/surveys/${link.body.token}`, { method: 'POST', body: { score: 9 } }))
        .status,
    ).toBe(409)
    const surveys = await desk('owner', '/surveys')
    expect(surveys.body.summary.nps).toMatchObject({ responses: 1, score: -100, lowSample: true })
    expect(surveys.body.responses[0]).toMatchObject({
      score: 3,
      comment: 'Долго отвечали',
      low: true,
    })
    expect(surveys.body.responses[0].followUpTicket.subject).toContain('Низкая оценка NPS: 3 из 10')
    expect(surveys.body.links).toMatchObject({ sent: 1, answered: 1, responseRate: 100 })
  })

  it('creates a CSAT link when a ticket is solved, if enabled', async () => {
    expect(
      (await desk('member', '/surveys/settings', { method: 'PUT', body: { csatOnSolve: true } }))
        .status,
    ).toBe(403)
    const saved = await desk('owner', '/surveys/settings', {
      method: 'PUT',
      body: { csatOnSolve: true },
    })
    expect(saved.body.settings.csatOnSolve).toBe(true)
    const made = await desk('owner', '/tickets', {
      method: 'POST',
      body: { subject: 'Вопрос по доставке' },
    })
    const solved = await desk('owner', `/tickets/${made.body.ticket.id}`, {
      method: 'PATCH',
      body: { version: made.body.ticket.version, status: 'solved' },
    })
    expect(solved.body.csatLink.token).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    const answer = await pub(`/public/surveys/${solved.body.csatLink.token}`, {
      method: 'POST',
      body: { score: 5 },
    })
    expect(answer.status).toBe(201)
    const forTicket = await desk('owner', `/tickets/${made.body.ticket.id}/surveys`)
    expect(forTicket.body.items[0]).toMatchObject({ kind: 'csat', score: 5, low: false })
    expect((await desk('owner', '/surveys')).body.summary.csat).toMatchObject({
      responses: 1,
      score: 100,
    })
  })
})
