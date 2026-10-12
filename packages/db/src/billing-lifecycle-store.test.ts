import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BillingLifecycleStoreError,
  createPgliteDb,
  DrizzleBillingLifecycleStore,
  subscriptions,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let store: DrizzleBillingLifecycleStore

const workspaceId = 'ws_lifecycle'
const now = new Date('2026-10-12T09:00:00.000Z')
const afterPeriod = new Date('2026-11-01T00:00:01.000Z')
const periodStart = '2026-10-01T00:00:00.000Z'
const periodEnd = '2026-11-01T00:00:00.000Z'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  store = new DrizzleBillingLifecycleStore(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: workspaceId,
    name: 'Lifecycle Workspace',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
})

afterEach(async () => close())

async function seedSubscription(
  overrides: Partial<typeof subscriptions.$inferInsert> = {},
): Promise<void> {
  await db.insert(subscriptions).values({
    id: 'sub_lifecycle',
    workspaceId,
    planId: 'plan_start',
    status: 'ACTIVE',
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: false,
    provider: 'YOOKASSA',
    providerStateUpdatedAt: periodStart,
    createdAt: periodStart,
    updatedAt: periodStart,
    ...overrides,
  })
}

describe('DrizzleBillingLifecycleStore', () => {
  it('schedules cancellation at period end idempotently without changing paid status', async () => {
    await seedSubscription()

    const first = await store.scheduleCancellation(workspaceId, now)
    const replay = await store.scheduleCancellation(
      workspaceId,
      new Date('2026-10-12T09:05:00.000Z'),
    )

    expect(first).toMatchObject({
      workspaceId,
      status: 'ACTIVE',
      planId: 'plan_start',
      cancelAtPeriodEnd: true,
      canceledAt: null,
      currentPeriodEnd: periodEnd,
      updatedAt: now.toISOString(),
    })
    expect(replay.cancelAtPeriodEnd).toBe(true)
    expect(replay.canceledAt).toBeNull()
    expect(replay.updatedAt).toBe(now.toISOString())
  })

  it('resumes only a still-live scheduled cancellation and is idempotent', async () => {
    await seedSubscription({
      cancelAtPeriodEnd: true,
      canceledAt: null,
    })

    const resumed = await store.resumeCancellation(workspaceId, now)
    const replay = await store.resumeCancellation(workspaceId, new Date('2026-10-12T09:05:00.000Z'))

    expect(resumed).toMatchObject({
      status: 'ACTIVE',
      cancelAtPeriodEnd: false,
      canceledAt: null,
      currentPeriodEnd: periodEnd,
      updatedAt: now.toISOString(),
    })
    expect(replay.cancelAtPeriodEnd).toBe(false)
    expect(replay.canceledAt).toBeNull()
    expect(replay.updatedAt).toBe(now.toISOString())
  })

  it.each(['PAST_DUE', 'GRACE_PERIOD'] as const)(
    'allows scheduling cancellation while %s still has a live paid period',
    async (status) => {
      await seedSubscription({ status })
      await expect(store.scheduleCancellation(workspaceId, now)).resolves.toMatchObject({
        status,
        cancelAtPeriodEnd: true,
        canceledAt: null,
      })
    },
  )

  it.each(['NONE', 'TRIALING', 'CANCELED', 'EXPIRED'] as const)(
    'fails closed for %s instead of granting lifecycle mutation authority',
    async (status) => {
      await seedSubscription({ status })
      await expect(store.scheduleCancellation(workspaceId, now)).rejects.toMatchObject({
        code: 'SUBSCRIPTION_LIFECYCLE_CONFLICT',
      })
      await expect(store.resumeCancellation(workspaceId, now)).rejects.toMatchObject({
        code: 'SUBSCRIPTION_LIFECYCLE_CONFLICT',
      })
    },
  )

  it('fails closed once the paid period has ended for cancel/resume mutations', async () => {
    await seedSubscription({ currentPeriodEnd: now.toISOString() })

    await expect(store.scheduleCancellation(workspaceId, now)).rejects.toBeInstanceOf(
      BillingLifecycleStoreError,
    )
    await expect(store.scheduleCancellation(workspaceId, now)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_LIFECYCLE_CONFLICT',
    })
  })

  it('returns SUBSCRIPTION_NOT_FOUND when the workspace has no subscription', async () => {
    await expect(store.scheduleCancellation(workspaceId, now)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_NOT_FOUND',
    })
    await expect(store.resumeCancellation(workspaceId, now)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_NOT_FOUND',
    })
  })

  it('serializes concurrent cancel requests onto one durable cancellation state', async () => {
    await seedSubscription()
    const results = await Promise.all([
      store.scheduleCancellation(workspaceId, now),
      store.scheduleCancellation(workspaceId, now),
      store.scheduleCancellation(workspaceId, now),
    ])

    expect(results.every((item) => item.cancelAtPeriodEnd)).toBe(true)
    expect(results.every((item) => item.canceledAt === null)).toBe(true)
    expect(new Set(results.map((item) => item.updatedAt))).toEqual(new Set([now.toISOString()]))
  })

  it('leaves a still-live paid period unchanged during reconciliation', async () => {
    await seedSubscription()

    const result = await store.reconcilePeriodEnd(workspaceId, now)

    expect(result).toMatchObject({
      status: 'ACTIVE',
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      updatedAt: periodStart,
    })
  })

  it('expires an ended paid period without a scheduled cancellation and keeps replay idempotent', async () => {
    await seedSubscription()

    const first = await store.reconcilePeriodEnd(workspaceId, afterPeriod)
    const replay = await store.reconcilePeriodEnd(workspaceId, new Date('2026-11-01T00:05:00.000Z'))

    expect(first).toMatchObject({
      status: 'EXPIRED',
      cancelAtPeriodEnd: false,
      canceledAt: null,
      currentPeriodEnd: periodEnd,
      updatedAt: afterPeriod.toISOString(),
    })
    expect(replay).toMatchObject({
      status: 'EXPIRED',
      canceledAt: null,
      updatedAt: afterPeriod.toISOString(),
    })
  })

  it('terminalizes a scheduled ended period as canceled at the exact period end', async () => {
    await seedSubscription({ cancelAtPeriodEnd: true, canceledAt: null })

    const result = await store.reconcilePeriodEnd(workspaceId, afterPeriod)

    expect(result).toMatchObject({
      status: 'CANCELED',
      cancelAtPeriodEnd: true,
      canceledAt: periodEnd,
      currentPeriodEnd: periodEnd,
      updatedAt: afterPeriod.toISOString(),
    })
  })

  it.each(['PAST_DUE', 'GRACE_PERIOD'] as const)(
    'expires ended %s period without inventing provider activity',
    async (status) => {
      await seedSubscription({ status })
      await expect(store.reconcilePeriodEnd(workspaceId, afterPeriod)).resolves.toMatchObject({
        status: 'EXPIRED',
        currentPeriodEnd: periodEnd,
        canceledAt: null,
      })
    },
  )
})
