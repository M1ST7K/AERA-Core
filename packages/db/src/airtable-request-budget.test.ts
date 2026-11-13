import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { createPgliteDb, DrizzleTenantStore } from './index'
import { airtableRequestBudgets } from './schema'

const BASE = 'app11111111111111'
const OTHER = 'app22222222222222'
const workspace = (id: string) => ({
  id,
  name: id,
  baseCurrency: 'RUB',
  timezone: 'UTC',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
})

describe('Airtable distributed request reservations (migration 0086)', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>>
  let store: DrizzleTenantStore

  beforeAll(async () => {
    pg = await createPgliteDb()
    store = new DrizzleTenantStore(pg.db)
    for (const id of ['ws_budget_a', 'ws_budget_b']) await store.createWorkspace(workspace(id))
  }, 60_000)
  afterAll(async () => {
    await pg?.close()
  })

  it('never keeps a PostgreSQL transaction open across a slow provider HTTP call', async () => {
    const repo = await store.forWorkspace('ws_budget_a')
    let started!: () => void
    let finish!: (value: { status: number }) => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const pending = repo.withAirtableRequestGate(BASE, async () => {
      started()
      return new Promise<{ status: number }>((resolve) => {
        finish = resolve
      })
    })
    try {
      await entered
      // This query would wait on PGlite's transaction slot if send() were
      // still running inside a database transaction as in the old gate.
      const query = await pg.db
        .select({ baseId: airtableRequestBudgets.baseId })
        .from(airtableRequestBudgets)
        .where(eq(airtableRequestBudgets.baseId, BASE))
      expect(query).toHaveLength(1)
      expect(query[0]?.baseId).toBe(BASE)
    } finally {
      if (finish) finish({ status: 200 })
      await pending
    }
  })

  it('spaces reservations for a shared base across tenant repositories', async () => {
    const a = await store.forWorkspace('ws_budget_a')
    const b = await store.forWorkspace('ws_budget_b')
    const starts: number[] = []
    const result = await Promise.all([
      a.withAirtableRequestGate(OTHER, async () => {
        starts.push(Date.now())
        return { status: 200 }
      }),
      b.withAirtableRequestGate(OTHER, async () => {
        starts.push(Date.now())
        return { status: 200 }
      }),
    ])
    expect(result).toEqual([{ status: 200 }, { status: 200 }])
    expect(starts).toHaveLength(2)
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(170)
    expect(starts[1]! - starts[0]!).toBeLessThan(2_000)
  })

  it('persists a 429 cooldown before returning, without sleeping in the SQL transaction', async () => {
    const repo = await store.forWorkspace('ws_budget_b')
    const start = Date.now()
    const result = await repo.withAirtableRequestGate(BASE, async () => ({ status: 429 }))
    expect(result.status).toBe(429)
    expect(Date.now() - start).toBeLessThan(2_000)
    const [row] = await pg.db
      .select()
      .from(airtableRequestBudgets)
      .where(eq(airtableRequestBudgets.baseId, BASE))
    expect(row?.blockedUntil).toBeDefined()
    expect(Date.parse(row!.blockedUntil)).toBeGreaterThan(Date.now() + 29_000)
    expect(Date.parse(row!.nextAt)).toBeGreaterThanOrEqual(Date.parse(row!.blockedUntil))
  })

  it('schedules forty-five same-base readers across two workspaces without a burst', async () => {
    const a = await store.forWorkspace('ws_budget_a')
    const b = await store.forWorkspace('ws_budget_b')
    const base = 'app33333333333333'
    const starts: number[] = []
    const replies = await Promise.all(
      Array.from({ length: 45 }, (_, index) =>
        (index % 2 === 0 ? a : b).withAirtableRequestGate(base, async () => {
          starts.push(Date.now())
          return { status: 200 }
        }),
      ),
    )
    expect(replies).toHaveLength(45)
    expect(replies.every((reply) => reply.status === 200)).toBe(true)
    expect(starts).toHaveLength(45)
    const ordered = starts.slice().sort((left, right) => left - right)
    for (let index = 1; index < ordered.length; index += 1)
      expect(ordered[index]! - ordered[index - 1]!).toBeGreaterThanOrEqual(160)
    expect(ordered[ordered.length - 1]! - ordered[0]!).toBeGreaterThanOrEqual(9_000)
  }, 60_000)

  it('rejects malformed base IDs before a reservation is written', async () => {
    const repo = await store.forWorkspace('ws_budget_a')
    await expect(
      repo.withAirtableRequestGate('app11111111111111;DROP TABLE workspaces', async () => ({
        status: 200,
      })),
    ).rejects.toThrow('Invalid Airtable base')
    const rows = await pg.db.select().from(airtableRequestBudgets)
    expect(rows.every((row) => /^app[A-Za-z0-9]{14}$/.test(row.baseId))).toBe(true)
  })
})
