import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzleTenantStore } from './store'

const NOW = '2026-10-22T12:00:00.000Z'

function workspace(id: string): Workspace {
  return {
    id,
    name: id,
    baseCurrency: 'EUR',
    timezone: 'Europe/Amsterdam',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

async function save(store: MemoryTenantStore | DrizzleTenantStore, workspaceId: string) {
  const repo = await store.forWorkspace(workspaceId)
  await repo.runSales(async (writer, audit) => {
    await writer.insert({
      id: 'mbx_1',
      kind: 'mailbox',
      status: 'active',
      ownerId: 'user_1',
      subjectType: null,
      subjectId: null,
      currency: null,
      amountMinor: null,
      periodStart: null,
      periodEnd: null,
      searchText: 'personal owner@example.com',
      createdAt: NOW,
      updatedAt: NOW,
      payload: { address: 'owner@example.com' },
    })
    await writer.insert({
      id: 'fc_unknown',
      kind: 'forecast_item',
      status: 'unknown',
      ownerId: 'user_1',
      subjectType: 'deal',
      subjectId: 'deal_1',
      currency: 'EUR',
      amountMinor: null,
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
      searchText: 'proposal pipeline',
      createdAt: NOW,
      updatedAt: '2026-10-22T12:00:00.000Z',
      payload: { category: 'pipeline' },
    })
    await audit({
      id: 'aud_1',
      actorId: 'user_1',
      action: 'sales_forecast_item_saved',
      targetType: 'forecast_item',
      targetId: 'fc_unknown',
      at: NOW,
      details: { amountMinor: null, origin: 'user' },
    })
  })
  const page = await repo.runSales((writer) =>
    writer.query({
      kind: 'forecast_item',
      status: null,
      ownerId: null,
      subjectType: null,
      subjectId: null,
      q: 'proposal',
      periodStart: '2026-10-01T00:00:00.000Z',
      periodEnd: '2026-11-01T00:00:00.000Z',
      cursor: null,
      limit: 20,
    }),
  )
  return { page, audits: await repo.listAudit() }
}

describe('sales store parity', () => {
  let pg: { db: PgliteDb; close: () => Promise<void> }

  beforeAll(async () => {
    pg = await createPgliteDb()
  })

  afterAll(async () => {
    await pg.close()
  })

  it('returns the same unknown forecast row and audit from memory and postgres', async () => {
    const memory = new MemoryTenantStore()
    await memory.createWorkspace(workspace('ws_mem'))
    const drizzle = new DrizzleTenantStore(pg.db)
    await drizzle.createWorkspace(workspace('ws_pg'))
    const left = await save(memory, 'ws_mem')
    const right = await save(drizzle, 'ws_pg')
    expect(left.page.items.map((row) => ({ ...row, id: 'fc_unknown' }))).toEqual(
      right.page.items.map((row) => row),
    )
    expect(left.page.items[0]?.amountMinor).toBeNull()
    expect(right.page.nextCursor).toBe(left.page.nextCursor)
    expect(left.audits.map((entry) => entry.action)).toEqual(['sales_forecast_item_saved'])
    expect(right.audits.map((entry) => entry.action)).toEqual(['sales_forecast_item_saved'])
    const other = await drizzle.forWorkspace('ws_pg')
    const hidden = await other.runSales((writer) => writer.get('missing'))
    expect(hidden).toBeNull()
  }, 20_000)
})
