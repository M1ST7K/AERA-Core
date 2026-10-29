import { MVP_ENTITLEMENTS, type PaymentDecision } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, DrizzleTenantStore } from './index'

const workspace = {
  id: 'ws_payment_decisions',
  name: 'Payment decisions',
  baseCurrency: 'RUB',
  timezone: 'UTC',
  locale: 'ru',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
}

const decision = (overrides: Partial<PaymentDecision> = {}): PaymentDecision => ({
  workspaceId: workspace.id,
  paymentId: 'pay_1',
  kind: 'linked',
  outcomeRecordId: 'rec_deal_1',
  decidedBy: 'user_1',
  decidedAt: '2026-10-29T10:00:00.000Z',
  ...overrides,
})

describe('payment decision store parity', () => {
  const memory = new MemoryTenantStore()
  let pg: Awaited<ReturnType<typeof createPgliteDb>>

  beforeAll(async () => {
    pg = await createPgliteDb()
    await memory.createWorkspace(workspace)
    await new DrizzleTenantStore(pg.db).createWorkspace(workspace)
  })

  it('keeps one answer per payment, replaces it, and undo deletes it', async () => {
    for (const store of [memory, new DrizzleTenantStore(pg.db)]) {
      const repo = await store.forWorkspace(workspace.id)
      await repo.savePaymentDecision(decision())
      await repo.savePaymentDecision(
        decision({
          kind: 'not_customer',
          outcomeRecordId: null,
          decidedAt: '2026-10-29T11:00:00.000Z',
        }),
      )
      expect(await repo.listPaymentDecisions()).toEqual([
        decision({
          kind: 'not_customer',
          outcomeRecordId: null,
          decidedAt: '2026-10-29T11:00:00.000Z',
        }),
      ])
      expect(await repo.deletePaymentDecision('pay_1')).toBe(true)
      expect(await repo.deletePaymentDecision('pay_1')).toBe(false)
      expect(await repo.listPaymentDecisions()).toEqual([])
    }
  })

  it('the database rejects a link without an outcome', async () => {
    const repo = await new DrizzleTenantStore(pg.db).forWorkspace(workspace.id)
    await expect(repo.savePaymentDecision(decision({ outcomeRecordId: null }))).rejects.toThrow()
  })
})
