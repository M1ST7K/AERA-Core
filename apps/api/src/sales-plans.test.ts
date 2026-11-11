import type { AuthSessionDto } from '@aera/contracts'
import type { CrmDeal, CrmStage } from '@aera/domain'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { computeSalesResults } from './sales-plans'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

beforeEach(async () => {
  ctx = await bootstrapDemoApi({ now: () => new Date('2026-11-11T12:00:00.000Z') })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

const stage = (id: string, kind: CrmStage['kind'], probability: number | null): CrmStage => ({
  id,
  workspaceId: 'w',
  pipelineId: 'p',
  name: id,
  position: 0,
  kind,
  probability,
  forecastCategory: 'pipeline',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})

const deal = (over: Partial<CrmDeal>): CrmDeal => ({
  id: over.id ?? 'd',
  workspaceId: 'w',
  objectType: 'deal',
  ownerUserId: 'u1',
  properties: {},
  tagIds: [],
  version: 1,
  createdAt: '2026-11-02T10:00:00.000Z',
  updatedAt: '2026-11-02T10:00:00.000Z',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  name: 'Deal',
  pipelineId: 'p',
  stageId: 'open',
  amountMinor: 100_00,
  currency: 'RUB',
  amountSource: 'manual',
  expectedCloseDate: null,
  stageChangedAt: '2026-11-02T10:00:00.000Z',
  closedAt: null,
  ...over,
})

describe('sales results', () => {
  const stages = new Map([
    ['open', stage('open', 'open', 40)],
    ['won', stage('won', 'won', 100)],
    ['lost', stage('lost', 'lost', 0)],
  ])

  it('counts won amount in base currency and keeps unknown amounts out of the sum', () => {
    const { owners, team } = computeSalesResults({
      deals: [
        deal({
          id: 'a',
          stageId: 'won',
          amountMinor: 500_00,
          createdAt: '2026-10-28T10:00:00.000Z',
          closedAt: '2026-11-07T10:00:00.000Z',
        }),
        deal({ id: 'b', stageId: 'won', amountMinor: null, closedAt: '2026-11-08T10:00:00.000Z' }),
        deal({ id: 'c', stageId: 'won', currency: 'USD', closedAt: '2026-11-08T10:00:00.000Z' }),
        deal({ id: 'd', stageId: 'lost', closedAt: '2026-11-09T10:00:00.000Z' }),
        deal({ id: 'e', stageId: 'open', amountMinor: 1000_00 }),
        deal({
          id: 'f',
          stageId: 'won',
          closedAt: '2026-10-30T10:00:00.000Z',
          ownerUserId: 'u2',
          createdAt: '2026-10-01T00:00:00.000Z',
        }),
      ],
      stages,
      tasks: [
        { ownerId: 'u1', status: 'completed', updatedAt: '2026-11-03T10:00:00.000Z' },
        { ownerId: 'u1', status: 'open', updatedAt: '2026-11-03T10:00:00.000Z' },
      ],
      period: '2026-11',
      timeZone: 'Europe/Moscow',
      currency: 'RUB',
    })
    const u1 = owners.find((row) => row.ownerKey === 'u1')!
    expect(u1).toMatchObject({
      wonAmountMinor: 500_00,
      wonAmountUnknown: 2,
      wonCount: 3,
      lostCount: 1,
      winRate: 0.75,
      newDeals: 4,
      openCount: 1,
      pipelineMinor: 1000_00,
      weightedMinor: 400_00,
      tasksDone: 1,
      avgCycleDays: expect.any(Number),
    })
    // u2 won in October only: no November row.
    expect(owners.find((row) => row.ownerKey === 'u2')).toBeUndefined()
    expect(team).toMatchObject({ ownerKey: '*', wonCount: 3, wonAmountMinor: 500_00 })
  })

  it('uses the workspace time zone for the month edge', () => {
    const base = { stages, tasks: [], currency: 'RUB' }
    const late = deal({ stageId: 'won', closedAt: '2026-10-31T22:30:00.000Z' })
    expect(
      computeSalesResults({ ...base, deals: [late], period: '2026-11', timeZone: 'Europe/Moscow' })
        .team.wonCount,
    ).toBe(1)
    expect(
      computeSalesResults({ ...base, deals: [late], period: '2026-11', timeZone: 'UTC' }).team
        .wonCount,
    ).toBe(0)
  })
})

describe('sales plans routes', () => {
  it('returns results and plan progress, deletes a plan with target null', async () => {
    const empty = await call('GET', '/sales-plans?period=2026-11')
    expect(empty.status).toBe(200)
    expect(empty.body).toMatchObject({
      period: '2026-11',
      canEdit: true,
      scope: 'team',
      truncated: false,
    })

    const created = await call('POST', '/crm/deals', {
      name: 'Кресла Oslo',
      amountMinor: 126_000_00,
    })
    expect(created.status).toBe(201)

    const put = await call('PUT', '/sales-plans', {
      period: '2026-11',
      ownerKey: '*',
      metric: 'new_deals',
      target: 4,
    })
    expect(put.status).toBe(200)
    const read = await call('GET', '/sales-plans?period=2026-11')
    expect(read.body['team'].newDeals).toBeGreaterThanOrEqual(1)
    expect(read.body['team'].plans['new_deals']).toMatchObject({
      target: 4,
      actual: read.body['team'].newDeals,
    })

    expect(
      (
        await call('PUT', '/sales-plans', {
          period: '2026-11',
          ownerKey: '*',
          metric: 'new_deals',
          target: null,
        })
      ).status,
    ).toBe(200)
    expect((await call('GET', '/sales-plans?period=2026-11')).body['team'].plans).toEqual({})
  })

  it('rejects bad input and owners outside the workspace', async () => {
    expect((await call('GET', '/sales-plans?period=2026-13')).status).toBe(400)
    const bad = await call('PUT', '/sales-plans', {
      period: '26-11',
      ownerKey: '*',
      metric: 'calls',
      target: -1,
    })
    expect(bad.status).toBe(400)
    expect(bad.body['error'].fields ?? bad.body['error'].details).toBeTruthy()
    const stranger = await call('PUT', '/sales-plans', {
      period: '2026-11',
      ownerKey: 'someone-else',
      metric: 'won_count',
      target: 3,
    })
    expect(stranger.status).toBe(400)
    const unassigned = await call('PUT', '/sales-plans', {
      period: '2026-11',
      ownerKey: 'unassigned',
      metric: 'won_count',
      target: 3,
    })
    expect(unassigned.status).toBe(400)
  })
})
