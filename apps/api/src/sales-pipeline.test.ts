import type { AuthSessionDto } from '@aera/contracts'
import type { DealScoreListDto, SalesPipelineDto } from '@aera/contracts/sales'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

function month() {
  const at = new Date()
  return {
    key: `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}`,
    from: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString(),
    to: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString(),
  }
}

const headers = (accessToken = token) => ({
  authorization: `Bearer ${accessToken}`,
  'content-type': 'application/json',
})

const get = (path: string, workspaceId = DEMO_WORKSPACE_ID, accessToken = token) =>
  ctx.app.request(`/v1/workspaces/${workspaceId}/sales-operations${path}`, {
    headers: headers(accessToken),
  })

let keys = 0
const command = (body: Record<string, unknown>, workspaceId = DEMO_WORKSPACE_ID) =>
  ctx.app.request(`/v1/workspaces/${workspaceId}/sales-operations`, {
    method: 'POST',
    headers: { ...headers(), 'idempotency-key': `pipeline-${(keys += 1)}` },
    body: JSON.stringify({ origin: 'user', ...body }),
  })

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

describe('sales pipeline', () => {
  it('builds the month from synced deals and never folds open deals into closed', async () => {
    const response = await get(`/pipeline?month=${month().key}`)
    expect(response.status).toBe(200)
    const dto = (await response.json()) as SalesPipelineDto
    expect(dto.categories.map((category) => category.key)).toEqual([
      'closed',
      'commit',
      'best_case',
      'pipeline',
    ])
    expect(dto.currency).toBe('RUB')
    expect(dto.limitations).toEqual(['NO_CLOSE_DATE'])
    expect(dto.evidence.dealCount).toBe(
      dto.categories.slice(1).reduce((sum, category) => sum + category.count, 0),
    )
    const [closed, ...open] = dto.categories
    expect(dto.forecast).toBe(closed!.amount! + open.reduce((sum, row) => sum + row.weighted!, 0))
    expect(dto.goal).toBeNull()
    expect(dto.gap).toBeNull()
  })

  it('measures the team goal on verified paid money and keeps commits beside the forecast', async () => {
    const { from, to, key } = month()
    const goal = await command({
      action: 'save_goal',
      confirm: true,
      scope: 'team',
      name: 'Выручка месяца',
      metric: 'verified_paid_revenue',
      currency: 'RUB',
      targetMinor: 500_00,
      periodStart: from,
      periodEnd: to,
    })
    expect(goal.status).toBe(200)
    for (const amountMinor of [100_00, 150_00])
      expect(
        (
          await command({
            action: 'commit_forecast',
            confirm: true,
            currency: 'RUB',
            amountMinor,
            periodStart: from,
            periodEnd: to,
          })
        ).status,
      ).toBe(200)

    const dto = (await (await get(`/pipeline?month=${key}`)).json()) as SalesPipelineDto
    expect(dto.goal).toMatchObject({ name: 'Выручка месяца', target: 500_00 })
    expect(dto.gap).toBe(dto.forecast! - 500_00)
    expect(dto.commits).toHaveLength(1)
    expect(dto.commits[0]).toMatchObject({ userId: DEMO_USER_ID, amount: 150_00 })
    expect(dto.committedTotal).toBe(150_00)

    const section = (await (
      await get(`?section=goals&periodStart=${from}&periodEnd=${to}`)
    ).json()) as {
      goals: Array<{
        progress: { actual: number | null; availability: string; pace: string | null }
      }>
    }
    const progress = section.goals[0]!.progress
    expect(progress.availability).toBe('available')
    expect(progress.actual).toBe(dto.categories[0]!.amount)
    expect(['ahead', 'on_track', 'behind']).toContain(progress.pace)
  })

  it('does not invent a personal share of verified revenue', async () => {
    const { from, to } = month()
    await command({
      action: 'save_goal',
      confirm: true,
      scope: 'user',
      ownerUserId: DEMO_USER_ID,
      name: 'Личная',
      metric: 'verified_paid_revenue',
      currency: 'RUB',
      targetMinor: 100_00,
      periodStart: from,
      periodEnd: to,
    })
    const section = (await (
      await get(`?section=goals&periodStart=${from}&periodEnd=${to}`)
    ).json()) as { goals: Array<{ progress: Record<string, unknown> }> }
    expect(section.goals[0]!.progress).toMatchObject({
      actual: null,
      availability: 'unavailable',
      reason: 'owner_not_mapped',
      pace: null,
    })
  })

  it('reports unavailable instead of zero when nothing is connected', async () => {
    await ctx.runtime.store.createOwnedWorkspace(
      {
        id: 'ws_pipeline_empty',
        name: 'Empty',
        baseCurrency: 'RUB',
        timezone: 'UTC',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
      },
      DEMO_USER_ID,
    )
    const dto = (await (await get('/pipeline', 'ws_pipeline_empty')).json()) as SalesPipelineDto
    expect(dto).toMatchObject({ forecast: null, availability: 'unavailable', gap: null })
    expect(dto.limitations).toEqual(['NO_OUTCOME_SOURCE', 'NO_PAYMENT_SOURCE'])
    expect(dto.categories.every((category) => category.amount === null)).toBe(true)
    const scores = (await (
      await get('/deal-scores', 'ws_pipeline_empty')
    ).json()) as DealScoreListDto
    expect(scores).toMatchObject({
      availability: 'unavailable',
      unavailableReason: 'SOURCE_NOT_CONNECTED',
      total: 0,
    })
  })

  it('rejects bad months and needs membership and a session', async () => {
    expect((await get('/pipeline?month=2026-13')).status).toBe(400)
    await ctx.runtime.store.createWorkspace({
      id: 'ws_pipeline_other',
      name: 'Other',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    expect((await get('/pipeline', 'ws_pipeline_other')).status).toBe(404)
    expect((await get('/deal-scores', 'ws_pipeline_other')).status).toBe(404)
    expect(
      (await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/sales-operations/pipeline`))
        .status,
    ).toBe(401)
  })
})

describe('deal scores', () => {
  it('explains every point and pages with a stable cursor', async () => {
    const first = (await (await get('/deal-scores?limit=2')).json()) as DealScoreListDto
    expect(first.model).toBe('rules-v1')
    expect(first.availability).not.toBe('unavailable')
    for (const item of first.items)
      expect(item.score).toBe(
        Math.max(
          0,
          Math.min(100, 50 + item.factors.reduce((sum, factor) => sum + factor.points, 0)),
        ),
      )
    expect(first.total).toBeGreaterThan(2)
    const second = (await (
      await get(`/deal-scores?limit=2&cursor=${first.nextCursor}`)
    ).json()) as DealScoreListDto
    const seen = new Set(first.items.map((item) => item.outcomeId))
    expect(second.items.every((item) => !seen.has(item.outcomeId))).toBe(true)
    expect((await get('/deal-scores?limit=0')).status).toBe(400)
    expect((await get('/deal-scores?cursor=-1')).status).toBe(400)
  })
})
