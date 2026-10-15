import {
  BillingStoreError,
  createPgliteDb,
  DrizzleBillingLifecycleStore,
  DrizzleBillingStore,
  subscriptions,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from '@aera/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BillingPaymentService, type BillingPaymentProvider } from './billing-payments'

const workspaceId = 'ws_manual_renewal'
const now = new Date('2026-10-12T12:00:00.000Z')
const endedAt = '2026-10-01T00:00:00.000Z'
const liveUntil = '2026-11-01T00:00:00.000Z'

let db: PgliteDb
let close: () => Promise<void>
let billingStore: DrizzleBillingStore
let lifecycle: DrizzleBillingLifecycleStore

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  billingStore = new DrizzleBillingStore(db as unknown as AeraDatabase)
  lifecycle = new DrizzleBillingLifecycleStore(db as unknown as AeraDatabase)
  await db.insert(workspaces).values({
    id: workspaceId,
    name: 'Manual Renewal',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
  })
})

afterEach(async () => close())

async function seedPaidPeriod(input: { end: string; cancelAtPeriodEnd?: boolean }) {
  await db.insert(subscriptions).values({
    id: 'sub_manual_renewal',
    workspaceId,
    planId: 'plan_start',
    status: 'ACTIVE',
    currentPeriodStart: '2026-09-01T00:00:00.000Z',
    currentPeriodEnd: input.end,
    cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false,
    canceledAt: null,
    provider: 'YOOKASSA',
    providerStateUpdatedAt: '2026-09-01T00:00:00.000Z',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
  })
}

function provider() {
  const createPayment = vi.fn(
    async (input: Parameters<BillingPaymentProvider['createPayment']>[0]) => ({
      id: 'provider_manual_renewal',
      status: 'pending' as const,
      paid: false,
      amountMinor: input.amountMinor,
      currency: 'RUB' as const,
      createdAt: now.toISOString(),
      capturedAt: null,
      confirmationUrl: 'https://yookassa.test/manual-renewal',
      metadata: input.metadata,
      cancellationReason: null,
    }),
  )
  const getPayment = vi.fn(async (_paymentId: string) => {
    throw new Error('not used by checkout')
  })
  return {
    createPayment,
    client: { createPayment, getPayment } satisfies BillingPaymentProvider,
  }
}

const isoOrNull = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString()

async function storedSubscription() {
  const [row] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.workspaceId, workspaceId))
  if (!row) return row
  return {
    ...row,
    currentPeriodStart: isoOrNull(row.currentPeriodStart),
    currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
    trialStart: isoOrNull(row.trialStart),
    trialEnd: isoOrNull(row.trialEnd),
    canceledAt: isoOrNull(row.canceledAt),
    providerStateUpdatedAt: isoOrNull(row.providerStateUpdatedAt),
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
  }
}

describe('manual billing renewal boundary', () => {
  it('terminalizes an ended period as EXPIRED and creates one canonical renewal checkout', async () => {
    await seedPaidPeriod({ end: endedAt })
    const paymentProvider = provider()
    const service = new BillingPaymentService(
      billingStore,
      paymentProvider.client,
      () => now,
      lifecycle,
    )

    const result = await service.createCheckout({
      workspaceId,
      planCode: 'START',
      integrationSlotQuantity: 0,
      idempotencyKey: 'manual-renewal-1',
    })

    expect(result).toMatchObject({
      providerPaymentId: 'provider_manual_renewal',
      amountMinor: 299_000,
      currency: 'RUB',
    })
    expect(paymentProvider.createPayment).toHaveBeenCalledOnce()
    expect(await storedSubscription()).toMatchObject({
      status: 'EXPIRED',
      cancelAtPeriodEnd: false,
      canceledAt: null,
      currentPeriodEnd: endedAt,
    })
  })

  it('terminalizes a scheduled ended period as CANCELED before renewal checkout', async () => {
    await seedPaidPeriod({ end: endedAt, cancelAtPeriodEnd: true })
    const paymentProvider = provider()
    const service = new BillingPaymentService(
      billingStore,
      paymentProvider.client,
      () => now,
      lifecycle,
    )

    await expect(
      service.createCheckout({
        workspaceId,
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: 'manual-renewal-canceled',
      }),
    ).resolves.toMatchObject({ providerPaymentId: 'provider_manual_renewal' })

    expect(await storedSubscription()).toMatchObject({
      status: 'CANCELED',
      cancelAtPeriodEnd: true,
      canceledAt: endedAt,
    })
    expect(paymentProvider.createPayment).toHaveBeenCalledOnce()
  })

  it('keeps a live ACTIVE period blocked and never creates a second provider payment', async () => {
    await seedPaidPeriod({ end: liveUntil })
    const paymentProvider = provider()
    const service = new BillingPaymentService(
      billingStore,
      paymentProvider.client,
      () => now,
      lifecycle,
    )

    await expect(
      service.createCheckout({
        workspaceId,
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: 'manual-renewal-too-early',
      }),
    ).rejects.toBeInstanceOf(BillingStoreError)
    await expect(
      service.createCheckout({
        workspaceId,
        planCode: 'START',
        integrationSlotQuantity: 0,
        idempotencyKey: 'manual-renewal-too-early-2',
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_ALREADY_PAID' })

    expect(await storedSubscription()).toMatchObject({
      status: 'ACTIVE',
      currentPeriodEnd: liveUntil,
      cancelAtPeriodEnd: false,
    })
    expect(paymentProvider.createPayment).not.toHaveBeenCalled()
  })
})
