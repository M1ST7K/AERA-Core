import {
  BillingFoundationService,
  PaymentService,
  SignedTestPaymentProvider,
} from '@aera/billing'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DrizzleBillingRepository } from './billing-store'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzlePaymentRepository } from './payment-store'
import { users } from './schema'
import { DrizzleTenantStore } from './store'

let pg: { db: PgliteDb; close: () => Promise<void> }
let seq = 0

const workspace = {
  id: 'payment_ws_1',
  name: 'Payment Workspace',
  status: 'active' as const,
  baseCurrency: 'RUB',
  timezone: 'Europe/Moscow',
  locale: 'ru-RU',
  isDemo: false,
  entitlements: MVP_ENTITLEMENTS,
  expectedBusinessSources: 1,
}

function services() {
  const billing = new BillingFoundationService(new DrizzleBillingRepository(pg.db), {
    subscription: () => `sub_pay_${++seq}`,
    item: () => `item_pay_${++seq}`,
    slot: () => `slot_pay_${++seq}`,
  })
  const provider = new SignedTestPaymentProvider('pglite-payment-secret')
  const payments = new PaymentService(new DrizzlePaymentRepository(pg.db), billing, provider, {
    checkout: () => `checkout_pay_${++seq}`,
    webhook: () => `webhook_pay_${++seq}`,
    payment: () => `payment_pay_${++seq}`,
    invoice: () => `invoice_pay_${++seq}`,
    paymentAttempt: () => `attempt_pay_${++seq}`,
  })
  return { billing, payments, provider }
}

beforeAll(async () => {
  pg = await createPgliteDb()
  await pg.db.insert(users).values({
    id: 'payment_user_1',
    email: 'payment@example.com',
    displayName: 'Payment Owner',
    firstName: 'Payment',
    lastName: 'Owner',
    emailVerifiedAt: '2026-09-29T09:00:00.000Z',
    status: 'ACTIVE',
  })
  await new DrizzleTenantStore(pg.db).createOwnedWorkspace(workspace, 'payment_user_1')
  const { billing } = services()
  await billing.syncTrialSubscription({
    workspaceId: workspace.id,
    trialStart: '2026-09-29T10:00:00.000Z',
    trialEnd: '2026-10-06T10:00:00.000Z',
    status: 'TRIALING',
    at: new Date('2026-09-29T10:00:00.000Z'),
  })
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL payment lifecycle', () => {
  it('persists checkout, verified success and replay idempotency across service restart', async () => {
    const first = services()
    const checkout = await first.payments.createCheckout({
      workspaceId: workspace.id,
      actorUserId: 'payment_user_1',
      planCode: 'START',
      returnUrl: 'https://aera.example/billing/result',
      at: new Date('2026-09-29T12:00:00.000Z'),
    })
    expect(checkout.amountMinor).toBe(299_000)
    expect(checkout.status).toBe('REDIRECTED')

    const event = {
      id: 'pg_payment_event_1',
      type: 'checkout.succeeded' as const,
      workspaceId: workspace.id,
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'pg_provider_payment_1',
      providerInvoiceId: 'pg_provider_invoice_1',
      providerAttemptId: 'pg_provider_attempt_1',
      providerCustomerId: 'pg_customer_1',
      providerSubscriptionId: 'pg_subscription_1',
      amountMinor: 299_000,
      currency: 'RUB' as const,
      currentPeriodStart: '2026-09-29T12:05:00.000Z',
      currentPeriodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    }
    await first.payments.handleWebhook(
      first.provider.sign(event),
      new Date('2026-09-29T12:05:01.000Z'),
    )

    const restarted = services()
    expect((await restarted.billing.workspaceState(workspace.id)).subscription).toMatchObject({
      status: 'ACTIVE',
      planId: 'plan_start',
      providerSubscriptionId: 'pg_subscription_1',
    })
    expect((await restarted.payments.checkoutStatus(workspace.id, checkout.id)).status).toBe(
      'SUCCEEDED',
    )

    const replay = await restarted.payments.handleWebhook(
      restarted.provider.sign(event),
      new Date('2026-09-29T12:05:02.000Z'),
    )
    expect(replay.duplicate).toBe(true)
    expect(replay.processed).toBe(true)

    const stored = new DrizzlePaymentRepository(pg.db)
    expect((await stored.getPaymentByProviderId('pg_provider_payment_1'))?.status).toBe('SUCCEEDED')
    expect((await stored.getInvoiceByProviderId('pg_provider_invoice_1'))?.status).toBe('PAID')
    expect((await stored.getPaymentAttemptByProviderId('pg_provider_attempt_1'))?.status).toBe(
      'SUCCEEDED',
    )
  })
})
