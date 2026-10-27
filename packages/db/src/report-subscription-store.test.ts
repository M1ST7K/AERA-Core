import { randomUUID } from 'node:crypto'
import type { ReportDelivery, ReportSubscription } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPostgresDb, DrizzleTenantStore, migrateDatabaseUrl } from './index'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import {
  DrizzleReportSubscriptionStore,
  MemoryReportSubscriptionStore,
  type ReportSubscriptionStore,
} from './report-subscription-store'

const DATABASE_URL = process.env['AERA_TEST_DATABASE_URL']
const T0 = '2026-10-27T06:00:00.000Z'
const T1 = '2026-10-28T06:00:00.000Z'

function subscription(workspaceId: string, id = `rs_${randomUUID()}`): ReportSubscription {
  return {
    id,
    workspaceId,
    ownerUserId: 'user_a',
    name: 'Продажи',
    sliceType: 'analytics_view',
    sliceId: 'view_1',
    frequency: 'daily',
    localTime: '09:00',
    timezone: 'Europe/Moscow',
    weekday: null,
    dayOfMonth: null,
    deliveryChannel: 'telegram',
    recipientUserId: 'user_a',
    enabled: true,
    status: 'active',
    invalidReason: null,
    nextRunAt: T0,
    lastScheduledSlot: null,
    lastSuccessfulDeliveryAt: null,
    lastFailureAt: null,
    lastError: null,
    createdAt: '2026-10-26T00:00:00.000Z',
    updatedAt: '2026-10-26T00:00:00.000Z',
  }
}

function delivery(sub: ReportSubscription, slot = T0): ReportDelivery {
  return {
    id: `rd_${randomUUID()}`,
    workspaceId: sub.workspaceId,
    subscriptionId: sub.id,
    slot,
    status: 'pending',
    attempts: 0,
    nextAttemptAt: slot,
    leaseOwner: null,
    leaseExpiresAt: null,
    providerMessageId: null,
    errorCode: null,
    createdAt: slot,
    updatedAt: slot,
    sentAt: null,
  }
}

function contract(
  name: string,
  setup: () => Promise<{ store: ReportSubscriptionStore; ws: () => Promise<string> }>,
) {
  describe(name, () => {
    let store: ReportSubscriptionStore
    let ws: () => Promise<string>
    beforeAll(async () => {
      ;({ store, ws } = await setup())
    })

    it('records a slot once even when two schedulers race for it', async () => {
      const workspaceId = await ws()
      const sub = subscription(workspaceId)
      await store.insert(sub)
      const input = (id: string) => ({
        workspaceId,
        subscriptionId: sub.id,
        expectedNextRunAt: T0,
        nextRunAt: T1,
        delivery: { ...delivery(sub), id },
      })
      const results = await Promise.all([
        store.scheduleSlot(input('rd_a_' + sub.id)),
        store.scheduleSlot(input('rd_b_' + sub.id)),
      ])
      expect(results.sort()).toEqual(['scheduled', 'stale'])
      expect(await store.listDeliveries(workspaceId, sub.id, 10)).toHaveLength(1)
      const saved = await store.get(workspaceId, sub.id)
      expect(saved).toMatchObject({ nextRunAt: T1, lastScheduledSlot: T0 })

      // A restarted scheduler that still sees the old nextRunAt is stale, and a replayed slot is
      // a duplicate: neither creates a second delivery.
      await store.update({ ...saved!, nextRunAt: T0 })
      expect(await store.scheduleSlot(input('rd_c_' + sub.id))).toBe('duplicate')
      expect(await store.listDeliveries(workspaceId, sub.id, 10)).toHaveLength(1)
      expect(await store.dueWorkspaces(T1, 100)).toContain(workspaceId)
    })

    it('concurrent workers claim disjoint deliveries; leases guard every transition', async () => {
      const workspaceId = await ws()
      const sub = subscription(workspaceId)
      await store.insert({ ...sub, nextRunAt: T1 })
      for (let i = 0; i < 6; i += 1) {
        const slot = new Date(Date.parse(T0) - i * 86_400_000).toISOString()
        await store.scheduleSlot({
          workspaceId,
          subscriptionId: sub.id,
          expectedNextRunAt: T1,
          nextRunAt: T1,
          delivery: delivery(sub, slot),
        })
      }
      const claim = (owner: string) =>
        store.claimDeliveries(workspaceId, {
          now: T0,
          leaseOwner: owner,
          leaseUntil: '2026-10-27T06:05:00.000Z',
          limit: 4,
        })
      const [a, b] = await Promise.all([claim('w1'), claim('w2')])
      const ids = [...a, ...b].map((d) => d.id)
      expect(ids).toHaveLength(6)
      expect(new Set(ids).size).toBe(6)
      expect([...a, ...b].every((d) => d.status === 'claimed' && d.attempts === 1)).toBe(true)

      const first = a[0] ?? b[0]!
      const owner = a.includes(first) ? 'w1' : 'w2'
      const other = owner === 'w1' ? 'w2' : 'w1'
      expect(await store.markSending(workspaceId, first.id, other, T0)).toBe(false)
      expect(await store.markSending(workspaceId, first.id, owner, T0)).toBe(true)
      const sent = {
        status: 'sent' as const,
        errorCode: null,
        providerMessageId: '77',
        nextAttemptAt: T0,
        at: T0,
      }
      expect(await store.finishDelivery(workspaceId, first.id, other, sent)).toBe(false)
      expect(await store.finishDelivery(workspaceId, first.id, owner, sent)).toBe(true)
      expect(await store.finishDelivery(workspaceId, first.id, owner, sent)).toBe(false)
      expect(await store.countSentSince(workspaceId, '2026-10-27T00:00:00.000Z')).toBe(1)
    })

    it('a lease that expired before sending is reclaimed; one that expired mid-send is not resent', async () => {
      const workspaceId = await ws()
      const sub = subscription(workspaceId)
      await store.insert({ ...sub, nextRunAt: T1 })
      for (const slot of [T0, '2026-10-26T06:00:00.000Z'])
        await store.scheduleSlot({
          workspaceId,
          subscriptionId: sub.id,
          expectedNextRunAt: T1,
          nextRunAt: T1,
          delivery: delivery(sub, slot),
        })
      const lease = {
        now: T0,
        leaseOwner: 'dead',
        leaseUntil: '2026-10-27T06:01:00.000Z',
        limit: 10,
      }
      const claimed = await store.claimDeliveries(workspaceId, lease)
      expect(claimed).toHaveLength(2)
      await store.markSending(workspaceId, claimed[0]!.id, 'dead', T0)

      const later = '2026-10-27T06:02:00.000Z'
      const unknown = await store.abandonUnknown(workspaceId, later)
      expect(unknown.map((d) => d.id)).toEqual([claimed[0]!.id])
      expect(unknown[0]).toMatchObject({ status: 'failed', errorCode: 'DELIVERY_OUTCOME_UNKNOWN' })
      const again = await store.claimDeliveries(workspaceId, {
        ...lease,
        now: later,
        leaseOwner: 'alive',
      })
      expect(again.map((d) => d.id)).toEqual([claimed[1]!.id])
      expect(again[0]!.attempts).toBe(2)
    })

    it('deleting a subscription removes its deliveries and is scoped by workspace', async () => {
      const workspaceId = await ws()
      const otherWs = await ws()
      const sub = subscription(workspaceId)
      await store.insert(sub)
      await store.scheduleSlot({
        workspaceId,
        subscriptionId: sub.id,
        expectedNextRunAt: T0,
        nextRunAt: T1,
        delivery: delivery(sub),
      })
      expect(await store.get(otherWs, sub.id)).toBeNull()
      expect(await store.delete(otherWs, sub.id)).toBe(false)
      expect(await store.delete(workspaceId, sub.id)).toBe(true)
      expect(await store.listDeliveries(workspaceId, sub.id, 10)).toEqual([])
      expect(await store.list(workspaceId)).toEqual([])
    })
  })
}

contract('report subscriptions: memory store', async () => {
  let n = 0
  return { store: new MemoryReportSubscriptionStore(), ws: async () => `ws_mem_${(n += 1)}` }
})

describe.skipIf(!DATABASE_URL)('real PostgreSQL', () => {
  let pg: ReturnType<typeof createPostgresDb>
  beforeAll(async () => {
    await migrateDatabaseUrl(DATABASE_URL!)
    pg = createPostgresDb(DATABASE_URL!)
  })
  afterAll(async () => {
    await pg?.close()
  })
  contract('report subscriptions: PostgreSQL store', async () => {
    const tenants = new DrizzleTenantStore(pg.db)
    return {
      store: new DrizzleReportSubscriptionStore(pg.db),
      ws: async () => {
        const id = `ws_rs_${randomUUID().slice(0, 8)}`
        await tenants.createWorkspace({
          id,
          name: 'Reports',
          baseCurrency: 'RUB',
          timezone: 'Europe/Moscow',
          locale: 'ru-RU',
          isDemo: false,
          entitlements: MVP_ENTITLEMENTS,
        })
        return id
      },
    }
  })
})
