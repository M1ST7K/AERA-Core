import type { AuthSessionDto } from '@aera/contracts'
import type {
  DealScoreListDto,
  SalesForecastDto,
  SalesGoalDto,
  SalesGoalListDto,
} from '@aera/contracts/sales'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const monthNow = () => {
  const at = new Date()
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}`
}

function headers(accessToken = token) {
  return { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' }
}

const call = (path: string, init: { method?: string; body?: unknown; token?: string } = {}) =>
  ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, {
    method: init.method ?? 'GET',
    headers: headers(init.token),
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  })

async function memberToken(userId: string, role: 'admin' | 'member' = 'member') {
  await ctx.runtime.store.addMembership({ workspaceId: DEMO_WORKSPACE_ID, userId, role })
  return (await ctx.auth.issueSession(userId, 'test')).accessToken
}

function goalBody(overrides: Record<string, unknown> = {}) {
  return {
    metric: 'verified_paid_revenue',
    scope: 'workspace',
    periodKind: 'month',
    periodStart: `${monthNow()}-01`,
    target: 1_000_000_00,
    ...overrides,
  }
}

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

describe('sales goals API', () => {
  it('creates a workspace goal with server-computed progress and an audit entry', async () => {
    const created = await call('/goals', { method: 'POST', body: goalBody() })
    expect(created.status).toBe(201)
    const goal = (await created.json()) as SalesGoalDto
    expect(goal).toMatchObject({
      metric: 'verified_paid_revenue',
      scope: 'workspace',
      ownerUserId: null,
      currency: 'RUB',
      target: 1_000_000_00,
      createdBy: DEMO_USER_ID,
    })
    expect(goal.id).toMatch(/^goal_/)
    expect(goal.progress.expectedByNow).toBeGreaterThanOrEqual(0)
    if (goal.progress.actual === null) expect(goal.progress.pace).toBeNull()
    else expect(['ahead', 'on_track', 'behind']).toContain(goal.progress.pace)

    const list = (await (await call(`/goals?month=${monthNow()}`)).json()) as SalesGoalListDto
    expect(list.canManage).toBe(true)
    expect(list.items.map((item) => item.id)).toEqual([goal.id])

    const audit = await (await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    expect(audit.find((entry) => entry.action === 'goal_created')).toMatchObject({
      actorId: DEMO_USER_ID,
      targetId: goal.id,
      details: { target: 1_000_000_00, currency: 'RUB' },
    })
  })

  it('keeps one active goal per key and frees the key after archiving', async () => {
    const first = (await (
      await call('/goals', { method: 'POST', body: goalBody() })
    ).json()) as SalesGoalDto
    const duplicate = await call('/goals', { method: 'POST', body: goalBody({ target: 5 }) })
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ error: { code: 'GOAL_EXISTS' } })

    expect((await call(`/goals/${first.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await call(`/goals/${first.id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await call('/goals', { method: 'POST', body: goalBody() })).status).toBe(201)
    const actions = (await (await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit())
      .map((entry) => entry.action)
      .filter((action) => action.startsWith('goal_'))
    expect(actions).toEqual(['goal_created', 'goal_archived', 'goal_created'])
  })

  it('updates only the target and records before and after', async () => {
    const goal = (await (
      await call('/goals', { method: 'POST', body: goalBody() })
    ).json()) as SalesGoalDto
    const rejected = await call(`/goals/${goal.id}`, {
      method: 'PATCH',
      body: { target: 10, metric: 'completed_outcomes' },
    })
    expect(rejected.status).toBe(400)
    const updated = await call(`/goals/${goal.id}`, { method: 'PATCH', body: { target: 42_00 } })
    expect(updated.status).toBe(200)
    expect(await updated.json()).toMatchObject({ id: goal.id, target: 42_00 })
    const audit = await (await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    expect(audit.find((entry) => entry.action === 'goal_updated')?.details).toEqual({
      field: 'target',
      before: 1_000_000_00,
      after: 42_00,
    })
  })

  it('validates metric, period start, target and owner', async () => {
    const bad = [
      goalBody({ metric: 'expected_revenue' }),
      goalBody({ periodStart: `${monthNow()}-15` }),
      goalBody({ periodKind: 'quarter', periodStart: '2026-02-01' }),
      goalBody({ target: 0 }),
      goalBody({ target: 1.5 }),
      goalBody({ scope: 'user' }),
      goalBody({ scope: 'user', ownerUserId: 'user_not_member' }),
      goalBody({ ownerUserId: DEMO_USER_ID }),
    ]
    for (const body of bad)
      expect((await call('/goals', { method: 'POST', body })).status, JSON.stringify(body)).toBe(
        400,
      )
  })

  it('never invents a personal actual: user goals are OWNER_NOT_MAPPED', async () => {
    const created = await call('/goals', {
      method: 'POST',
      body: goalBody({
        scope: 'user',
        ownerUserId: DEMO_USER_ID,
        metric: 'completed_outcomes',
        target: 10,
      }),
    })
    expect(created.status).toBe(201)
    expect(((await created.json()) as SalesGoalDto).progress).toMatchObject({
      actual: null,
      attainment: null,
      pace: null,
      availability: 'unavailable',
      unavailableReason: 'OWNER_NOT_MAPPED',
    })
  })

  it('members read goals but only owners and admins manage them', async () => {
    const goal = (await (
      await call('/goals', { method: 'POST', body: goalBody() })
    ).json()) as SalesGoalDto
    const member = await memberToken('user_goal_member')
    const list = await call('/goals', { token: member })
    expect(list.status).toBe(200)
    expect(((await list.json()) as SalesGoalListDto).canManage).toBe(false)
    expect(
      (
        await call('/goals', {
          method: 'POST',
          body: goalBody({ metric: 'completed_outcomes' }),
          token: member,
        })
      ).status,
    ).toBe(403)
    expect(
      (await call(`/goals/${goal.id}`, { method: 'PATCH', body: { target: 1 }, token: member }))
        .status,
    ).toBe(403)
    expect((await call(`/goals/${goal.id}`, { method: 'DELETE', token: member })).status).toBe(403)

    const admin = await memberToken('user_goal_admin', 'admin')
    expect(
      (await call(`/goals/${goal.id}`, { method: 'PATCH', body: { target: 7 }, token: admin }))
        .status,
    ).toBe(200)
  })

  it('isolates workspaces and requires a session', async () => {
    await ctx.runtime.store.createWorkspace({
      id: 'ws_sales_other',
      name: 'Other',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    expect(
      (await ctx.app.request('/v1/workspaces/ws_sales_other/goals', { headers: headers() })).status,
    ).toBe(404)
    expect(
      (await ctx.app.request('/v1/workspaces/ws_sales_other/forecast', { headers: headers() }))
        .status,
    ).toBe(404)
    expect((await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/goals`)).status).toBe(401)
    const goal = (await (
      await call('/goals', { method: 'POST', body: goalBody() })
    ).json()) as SalesGoalDto
    const foreign = await ctx.app.request(`/v1/workspaces/ws_sales_other/goals/${goal.id}`, {
      method: 'DELETE',
      headers: headers(),
    })
    expect(foreign.status).toBe(404)
  })
})

describe('sales forecast API', () => {
  it('splits the month into categories and never sums expected into closed', async () => {
    const response = await call(`/forecast?month=${monthNow()}`)
    expect(response.status).toBe(200)
    const dto = (await response.json()) as SalesForecastDto
    expect(dto.categories.map((category) => category.key)).toEqual([
      'closed',
      'commit',
      'best_case',
      'pipeline',
    ])
    expect(dto.currency).toBe('RUB')
    expect(dto.goal).toBeNull()
    expect(dto.gap).toBeNull()
    const closed = dto.categories[0]!
    const openWeighted = dto.categories.slice(1).map((category) => category.weighted)
    if (dto.forecast !== null && closed.amount !== null && openWeighted.every((v) => v !== null))
      expect(dto.forecast).toBe(closed.amount + openWeighted.reduce((sum, v) => sum! + v!, 0)!)
    expect(dto.limitations).toEqual(['NO_CLOSE_DATE'])
    expect(dto.evidence.dealCount).toBe(
      dto.categories.slice(1).reduce((sum, category) => sum + category.count, 0),
    )
  })

  it('compares with the month goal and rolls up the latest call of each person', async () => {
    await call('/goals', { method: 'POST', body: goalBody({ target: 500_00 }) })
    const member = await memberToken('user_forecast_member')
    const first = await call('/forecast/submissions', {
      method: 'POST',
      body: { month: monthNow(), amount: 100_00, note: '  первый  ' },
    })
    expect(first.status).toBe(201)
    expect(await first.json()).toMatchObject({
      amount: 100_00,
      note: 'первый',
      userId: DEMO_USER_ID,
    })
    await call('/forecast/submissions', {
      method: 'POST',
      body: { month: monthNow(), amount: 150_00 },
    })
    await call('/forecast/submissions', {
      method: 'POST',
      body: { month: monthNow(), amount: 30_00 },
      token: member,
    })

    const dto = (await (await call(`/forecast?month=${monthNow()}`)).json()) as SalesForecastDto
    expect(dto.goal?.target).toBe(500_00)
    if (dto.forecast !== null) expect(dto.gap).toBe(dto.forecast - 500_00)
    expect(dto.submissions).toHaveLength(2)
    expect(dto.submittedTotal).toBe(180_00)
    expect(dto.submissions.find((row) => row.userId === DEMO_USER_ID)?.amount).toBe(150_00)

    const audit = await (await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    expect(audit.filter((entry) => entry.action === 'forecast_submitted')).toHaveLength(3)
  })

  it('rejects malformed months and calls', async () => {
    expect((await call('/forecast?month=2026-13')).status).toBe(400)
    for (const body of [
      { month: monthNow(), amount: -1 },
      { month: monthNow(), amount: 1.5 },
      { amount: 1 },
      { month: monthNow(), amount: 1, note: 'x'.repeat(501) },
      { month: monthNow(), amount: 1, userId: 'someone_else' },
    ])
      expect((await call('/forecast/submissions', { method: 'POST', body })).status).toBe(400)
  })
})

describe('deal scores API', () => {
  it('returns explainable open-deal scores with stable cursor paging', async () => {
    const first = (await (await call('/deal-scores?limit=2')).json()) as DealScoreListDto
    expect(first.model).toBe('rules-v1')
    expect(first.availability).not.toBe('unavailable')
    expect(first.unavailableReason).toBeNull()
    for (const item of first.items) {
      expect(item.score).toBe(
        Math.max(
          0,
          Math.min(100, 50 + item.factors.reduce((sum, factor) => sum + factor.points, 0)),
        ),
      )
      expect(['commit', 'best_case', 'pipeline']).toContain(item.category)
    }
    const scores = first.items.map((item) => item.score)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
    if (first.total > 2) {
      expect(first.nextCursor).toBe('2')
      const second = (await (
        await call(`/deal-scores?limit=2&cursor=${first.nextCursor}`)
      ).json()) as DealScoreListDto
      const ids = new Set(first.items.map((item) => item.outcomeId))
      expect(second.items.every((item) => !ids.has(item.outcomeId))).toBe(true)
    } else expect(first.nextCursor).toBeNull()
    expect((await call('/deal-scores?limit=0')).status).toBe(400)
    expect((await call('/deal-scores?cursor=-1')).status).toBe(400)
  })
})

describe('sales routes without sources', () => {
  it('report unavailable instead of zero when nothing is connected', async () => {
    await ctx.runtime.store.createOwnedWorkspace(
      {
        id: 'ws_sales_empty',
        name: 'Empty',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      },
      DEMO_USER_ID,
    )
    const get = (path: string) =>
      ctx.app.request(`/v1/workspaces/ws_sales_empty${path}`, { headers: headers() })
    const forecast = (await (await get('/forecast')).json()) as SalesForecastDto
    expect(forecast).toMatchObject({ forecast: null, availability: 'unavailable', gap: null })
    expect(forecast.limitations).toEqual(['NO_OUTCOME_SOURCE', 'NO_PAYMENT_SOURCE'])
    expect(forecast.categories.every((category) => category.amount === null)).toBe(true)

    const scores = (await (await get('/deal-scores')).json()) as DealScoreListDto
    expect(scores).toMatchObject({
      availability: 'unavailable',
      unavailableReason: 'SOURCE_NOT_CONNECTED',
      total: 0,
      items: [],
    })

    const created = await ctx.app.request('/v1/workspaces/ws_sales_empty/goals', {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(goalBody()),
    })
    expect(((await created.json()) as SalesGoalDto).progress).toMatchObject({
      actual: null,
      availability: 'unavailable',
      unavailableReason: 'SOURCE_NOT_CONNECTED',
    })
  })
})
