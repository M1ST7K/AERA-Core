import {
  SalesGoalExistsError,
  type ForecastSubmissionStore,
  type SalesGoal,
  type SalesGoalStore,
} from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, SALES_TENANT_TABLES, salesGoals, workspaces, type PgliteDb } from './index'
import {
  DrizzleForecastSubmissionStore,
  DrizzleSalesGoalStore,
  MemoryForecastSubmissionStore,
  MemorySalesGoalStore,
} from './sales-store'

let db: PgliteDb
let close: () => Promise<void>

const AT = '2026-10-22T10:00:00.000Z'

function goal(id: string, overrides: Partial<SalesGoal> = {}): SalesGoal {
  return {
    id,
    workspaceId: 'ws_sales_a',
    metric: 'verified_paid_revenue',
    scope: 'workspace',
    ownerUserId: null,
    periodKind: 'month',
    periodStart: '2026-10-01',
    target: 100_00,
    currency: 'RUB',
    createdBy: 'user_a',
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    ...overrides,
  }
}

beforeAll(async () => {
  ;({ db, close } = await createPgliteDb())
  await db.insert(workspaces).values(
    ['ws_sales_a', 'ws_sales_b'].map((id) => ({
      id,
      name: id,
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
    })),
  )
})

afterAll(async () => {
  await close()
})

describe('sales tables', () => {
  it('carry workspace_id and reject impossible rows', async () => {
    for (const table of SALES_TENANT_TABLES) expect('workspaceId' in table).toBe(true)
    await expect(
      db.insert(salesGoals).values({ ...goal('goal_bad_metric'), metric: 'expected_revenue' }),
    ).rejects.toThrow()
    await expect(
      db.insert(salesGoals).values(goal('goal_bad_target', { target: 0 })),
    ).rejects.toThrow()
    await expect(
      db.insert(salesGoals).values(goal('goal_user_no_owner', { scope: 'user' })),
    ).rejects.toThrow()
  })
})

const stores: Array<
  [string, () => { goals: SalesGoalStore; submissions: ForecastSubmissionStore }]
> = [
  [
    'drizzle',
    () => ({
      goals: new DrizzleSalesGoalStore(db),
      submissions: new DrizzleForecastSubmissionStore(db),
    }),
  ],
  [
    'memory',
    () => ({ goals: new MemorySalesGoalStore(), submissions: new MemoryForecastSubmissionStore() }),
  ],
]

describe.each(stores)('%s sales stores agree', (name, make) => {
  it('keep one active goal per key, allow it again after archive, and isolate workspaces', async () => {
    const { goals } = make()
    const first = goal(`goal_${name}_1`, { periodStart: `2027-0${name === 'drizzle' ? 1 : 2}-01` })
    await goals.create(first)
    await expect(goals.create({ ...first, id: `goal_${name}_2` })).rejects.toBeInstanceOf(
      SalesGoalExistsError,
    )
    await expect(goals.create({ ...first, id: `goal_${name}_2` })).rejects.toMatchObject({
      existingId: first.id,
    })
    await goals.create({
      ...first,
      id: `goal_${name}_owner`,
      scope: 'user',
      ownerUserId: 'user_b',
    })
    await goals.save({ ...first, archivedAt: AT, target: 5 })
    await goals.create({ ...first, id: `goal_${name}_3` })
    expect(await goals.get('ws_sales_b', first.id)).toBeUndefined()
    expect(await goals.get('ws_sales_a', first.id)).toMatchObject({ archivedAt: AT, target: 5 })
    const listed = (await goals.list('ws_sales_a')).filter((row) =>
      row.id.startsWith(`goal_${name}_`),
    )
    expect(listed.map((row) => row.id).sort()).toEqual(
      [`goal_${name}_1`, `goal_${name}_3`, `goal_${name}_owner`].sort(),
    )
    expect(await goals.list('ws_sales_b')).toEqual([])
  })

  it('append forecast calls and list them per month in order', async () => {
    const { submissions } = make()
    const month = name === 'drizzle' ? '2027-03-01' : '2027-04-01'
    const row = (id: string, submittedAt: string, workspaceId = 'ws_sales_a') => ({
      id,
      workspaceId,
      userId: 'user_a',
      periodStart: month,
      amountMinor: 10,
      currency: 'RUB',
      note: null,
      submittedAt,
    })
    await submissions.append(row(`fcs_${name}_2`, '2026-10-02T00:00:00.000Z'))
    await submissions.append(row(`fcs_${name}_1`, '2026-10-01T00:00:00.000Z'))
    await submissions.append(row(`fcs_${name}_b`, '2026-10-01T00:00:00.000Z', 'ws_sales_b'))
    expect((await submissions.list('ws_sales_a', month)).map((r) => r.id)).toEqual([
      `fcs_${name}_1`,
      `fcs_${name}_2`,
    ])
    expect(await submissions.list('ws_sales_a', '2020-01-01')).toEqual([])
  })
})
