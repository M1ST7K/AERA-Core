import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  activateAera2Catalog,
  aiUsageEvents,
  createPgliteDb,
  DrizzleAiRequestMeter,
  DrizzleBillingReader,
  subscriptionItems,
  subscriptions,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let reader: DrizzleBillingReader

const workspaceId = 'ws_billing_reader'
const periodEnd = '2026-11-01T00:00:00.000Z'
const freePeriodStart = '1970-01-01T00:00:00.000Z'
const freePeriodEnd = '9999-12-31T23:59:59.999Z'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  reader = new DrizzleBillingReader(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: workspaceId,
    name: 'Billing Reader Workspace',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
})

afterEach(async () => close())

describe('DrizzleBillingReader', () => {
  it('returns undefined when the workspace has no subscription row', async () => {
    await expect(reader.getSubscriptionAccess(workspaceId)).resolves.toBeUndefined()
  })

  it('returns only the minimal access projection and omits provider/payment authority', async () => {
    await db.insert(subscriptions).values({
      id: 'sub_reader',
      workspaceId,
      planId: 'plan_start',
      status: 'ACTIVE',
      currentPeriodStart: '2026-10-01T00:00:00.000Z',
      currentPeriodEnd: periodEnd,
      trialStart: '2026-09-01T00:00:00.000Z',
      trialEnd: '2026-09-08T00:00:00.000Z',
      cancelAtPeriodEnd: true,
      provider: 'YOOKASSA',
      providerCustomerId: 'provider_customer_private',
      providerSubscriptionId: 'provider_subscription_private',
      providerStateUpdatedAt: '2026-10-01T00:00:00.000Z',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
    })

    const result = await reader.getSubscriptionAccess(workspaceId)
    expect(result).toEqual({
      workspaceId,
      status: 'ACTIVE',
      currentPeriodEnd: periodEnd,
      trialStartedAt: null,
      trialEndsAt: null,
    })
    expect(Object.keys(result ?? {}).sort()).toEqual([
      'currentPeriodEnd',
      'status',
      'trialEndsAt',
      'trialStartedAt',
      'workspaceId',
    ])
    expect(JSON.stringify(result)).not.toContain('provider_customer_private')
    expect(JSON.stringify(result)).not.toContain('provider_subscription_private')
  })

  it('preserves terminal status and nullable period boundary without synthesizing authority', async () => {
    await db.insert(subscriptions).values({
      id: 'sub_reader_terminal',
      workspaceId,
      planId: null,
      status: 'EXPIRED',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-12T00:00:00.000Z',
    })

    await expect(reader.getSubscriptionAccess(workspaceId)).resolves.toEqual({
      workspaceId,
      status: 'EXPIRED',
      currentPeriodEnd: null,
      trialStartedAt: null,
      trialEndsAt: null,
    })
  })
})

describe('DrizzleAiRequestMeter', () => {
  let meter: DrizzleAiRequestMeter
  const at = new Date('2026-10-20T12:00:00.000Z')

  beforeEach(async () => {
    meter = new DrizzleAiRequestMeter(db as unknown as AeraDatabase)
    await db.insert(workspaces).values({
      id: 'ws_meter',
      name: 'Meter',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    })
  })

  async function subscribe(
    status: 'ACTIVE' | 'PAST_DUE' | 'GRACE_PERIOD' | 'EXPIRED',
    aiPacks = 0,
    currentPeriodEnd = '2026-11-05T10:00:00.000Z',
  ) {
    await db.insert(subscriptions).values({
      id: 'sub_meter',
      workspaceId: 'ws_meter',
      planId: 'plan_pro',
      status,
      currentPeriodStart: '2026-10-05T10:00:00.000Z',
      currentPeriodEnd,
    })
    if (aiPacks > 0)
      await db.insert(subscriptionItems).values({
        id: 'sit_meter_ai',
        workspaceId: 'ws_meter',
        subscriptionId: 'sub_meter',
        type: 'AI_REQUEST_PACK',
        aiRequestPackPriceId: 'ai_pack_price_month_2026_10_16',
        quantity: aiPacks,
      })
  }

  const freeUsage = {
    limit: 15,
    used: 0,
    remaining: 15,
    periodStart: freePeriodStart,
    periodEnd: freePeriodEnd,
    bucket: 'FREE_ALLOWANCE',
  }

  it('writes a prompt-free AI usage ledger event for each consumed request', async () => {
    await meter.consume('ws_meter', at)
    const events = await db.select().from(aiUsageEvents)
    expect(events).toEqual([
      expect.objectContaining({
        workspaceId: 'ws_meter',
        bucket: 'FREE_ALLOWANCE',
      }),
    ])
    expect(JSON.stringify(events)).not.toMatch(/prompt|question|message/i)
  })

  it('takes a keyed request once, even when it is repeated or raced', async () => {
    const first = await meter.consume('ws_meter', at, { key: 'call:job_1' })
    expect(first).toMatchObject({ allowed: true, usage: { used: 1 } })
    const again = await Promise.all(
      Array.from({ length: 4 }, () => meter.consume('ws_meter', at, { key: 'call:job_1' })),
    )
    expect(again.every((result) => result.allowed)).toBe(true)
    expect((await meter.getUsage('ws_meter', at)).used).toBe(1)
    await meter.consume('ws_meter', at, { key: 'call:job_2' })
    expect((await meter.getUsage('ws_meter', at)).used).toBe(2)
    expect(await db.select().from(aiUsageEvents)).toHaveLength(2)
  })

  it('takes several credits at once for long work, and refuses when they do not fit', async () => {
    const call = await meter.consume('ws_meter', at, { key: 'call:long', units: 12 })
    expect(call).toMatchObject({ allowed: true, usage: { used: 12, remaining: 3 } })
    const [event] = await db.select().from(aiUsageEvents)
    expect(event).toMatchObject({ units: 12 })
    // 4 more do not fit into the 3 left: nothing is taken.
    expect((await meter.consume('ws_meter', at, { key: 'call:next', units: 4 })).allowed).toBe(
      false,
    )
    expect((await meter.getUsage('ws_meter', at)).used).toBe(12)
    expect((await meter.consume('ws_meter', at, { units: 3 })).allowed).toBe(true)
    expect((await meter.getUsage('ws_meter', at)).used).toBe(15)
  })

  it('takes forced credits past the limit (work already done) once per key', async () => {
    await meter.consume('ws_meter', at, { units: 14 })
    const rest = await meter.consume('ws_meter', at, { key: 'call:a:rest', units: 5, force: true })
    expect(rest.allowed).toBe(true)
    await meter.consume('ws_meter', at, { key: 'call:a:rest', units: 5, force: true })
    expect((await meter.getUsage('ws_meter', at)).used).toBe(19)
    expect((await meter.consume('ws_meter', at)).allowed).toBe(false)
  })

  it('does not deny a keyed request that a concurrent call took as the last one', async () => {
    for (let i = 0; i < 14; i += 1) await meter.consume('ws_meter', at)
    const raced = await Promise.all([
      meter.consume('ws_meter', at, { key: 'call:job_last' }),
      meter.consume('ws_meter', at, { key: 'call:job_last' }),
    ])
    expect(raced.map((result) => result.allowed)).toEqual([true, true])
    expect((await meter.getUsage('ws_meter', at)).used).toBe(15)
    expect((await meter.consume('ws_meter', at, { key: 'call:job_other' })).allowed).toBe(false)
  })

  it('gives an unpaid workspace exactly 15 lifetime Ask AERA interactions', async () => {
    expect(await meter.getUsage('ws_meter', at)).toEqual(freeUsage)

    const later = new Date('2027-05-01T00:00:00.000Z')
    expect(await meter.getUsage('ws_meter', later)).toEqual(freeUsage)
  })

  it('meters an active paid plan plus historical AI packs over the valid paid period', async () => {
    await subscribe('ACTIVE', 2)
    const first = await meter.consume('ws_meter', at)
    expect(first).toEqual({
      allowed: true,
      usage: {
        limit: 6_000,
        used: 1,
        remaining: 5_999,
        periodStart: '2026-10-05T10:00:00.000Z',
        periodEnd: '2026-11-05T10:00:00.000Z',
        bucket: 'PAID_PLAN_ALLOWANCE',
      },
    })
    expect((await meter.consume('ws_meter', at)).usage.used).toBe(2)
  })

  it('gives a plan bought on the AERA 2.0 list its 2.0 credits; older buyers keep theirs', async () => {
    await activateAera2Catalog(db as unknown as AeraDatabase, '2026-10-01T00:00:00.000Z')
    await subscribe('ACTIVE')
    await db.insert(subscriptionItems).values({
      id: 'sit_meter_base',
      workspaceId: 'ws_meter',
      subscriptionId: 'sub_meter',
      type: 'BASE_PLAN',
      planPriceId: 'price_pro_month_rub_2026_10_01',
      quantity: 1,
    })
    expect((await meter.getUsage('ws_meter', at)).limit).toBe(6_000)
    await db
      .update(subscriptionItems)
      .set({ planPriceId: 'price_pro_month_2026_10_11' })
      .where(eq(subscriptionItems.id, 'sit_meter_base'))
    expect((await meter.getUsage('ws_meter', at)).limit).toBe(5_000)
  })

  it.each(['PAST_DUE', 'GRACE_PERIOD', 'EXPIRED'] as const)(
    'falls back to the lifetime free budget for %s subscriptions',
    async (status) => {
      await subscribe(status, 2)
      expect(await meter.getUsage('ws_meter', at)).toEqual(freeUsage)
    },
  )

  it('falls back to the lifetime free budget when an ACTIVE paid period has expired', async () => {
    await subscribe('ACTIVE', 2, '2026-10-20T11:59:59.999Z')
    expect(await meter.getUsage('ws_meter', at)).toEqual(freeUsage)
  })

  it('never overspends the 15-interaction free quota, even under concurrent requests', async () => {
    await db.execute(
      `insert into ai_request_usage (workspace_id, period_start, period_end, used)
       values ('ws_meter', '${freePeriodStart}', '${freePeriodEnd}', 12)`,
    )
    const results = await Promise.all(
      Array.from({ length: 6 }, () => meter.consume('ws_meter', at)),
    )
    expect(results.filter((result) => result.allowed)).toHaveLength(3)
    expect(results.find((result) => !result.allowed)?.usage).toMatchObject({
      limit: 15,
      used: 15,
    })
    expect((await meter.getUsage('ws_meter', at)).used).toBe(15)
  })

  it('does not constrain operator-granted workspaces', async () => {
    await db
      .update(workspaces)
      .set({ maxBusinessConnections: 2_147_483_647 })
      .where(eq(workspaces.id, 'ws_meter'))
    expect((await meter.consume('ws_meter', at)).allowed).toBe(true)
    expect((await meter.getUsage('ws_meter', at)).limit).toBe(2_147_483_647)
  })
})
