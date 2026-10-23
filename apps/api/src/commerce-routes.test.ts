import type { AuthService } from '@aera/auth'
import { MemoryCommerceStore } from '@aera/db'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { describe, expect, it } from 'vitest'
import { createApp } from './app'
import { registerCommerceRoutes } from './commerce-routes'

const NOW = '2026-10-22T12:00:00.000Z'
const HASH = 'b'.repeat(64)

function workspace(id: string): Workspace {
  return {
    id,
    name: id,
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

function appFor(store: MemoryTenantStore, commerce: MemoryCommerceStore, userId: string) {
  const auth = {
    resolveAccess: async () => ({ userId, sessionId: 'session_1' }),
  } as unknown as AuthService
  const app = createApp({
    runtime: { store } as unknown as IntegrationRuntime,
    auth,
    trackingSites: new Map(),
    corsOrigins: [],
    now: () => new Date(NOW),
  })
  registerCommerceRoutes(app, { auth, store, commerce, now: () => new Date(NOW) })
  return app
}

const send = (app: ReturnType<typeof createApp>, path: string, init: RequestInit = {}) =>
  app.request(`http://aera.test/v1${path}`, {
    ...init,
    headers: {
      authorization: 'Bearer test',
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  })

describe('customer commerce API', () => {
  it('records quote, invoice and a labeled manual payment without blending revenue', async () => {
    const store = new MemoryTenantStore()
    const commerce = new MemoryCommerceStore()
    await store.createWorkspace(workspace('ws_a'))
    await store.createWorkspace(workspace('ws_b'))
    await store.addMembership({
      workspaceId: 'ws_a',
      userId: 'owner_a',
      role: 'owner',
      status: 'active',
    })
    await store.addMembership({
      workspaceId: 'ws_a',
      userId: 'member_a',
      role: 'member',
      status: 'active',
    })
    await store.addMembership({
      workspaceId: 'ws_b',
      userId: 'owner_b',
      role: 'owner',
      status: 'active',
    })
    const owner = appFor(store, commerce, 'owner_a')
    const member = appFor(store, commerce, 'member_a')
    const other = appFor(store, commerce, 'owner_b')

    const denied = await send(member, '/workspaces/ws_a/commerce/products', {
      method: 'POST',
      headers: { 'idempotency-key': 'prod-1' },
      body: JSON.stringify({ name: 'Внедрение', amountMinor: 1000, currency: 'RUB' }),
    })
    expect(denied.status).toBe(403)
    expect((await denied.json()).error.code).toBe('PERMISSION_DENIED')

    const foreign = await send(owner, '/workspaces/ws_b/commerce')
    expect(foreign.status).toBe(404)

    const product = await send(owner, '/workspaces/ws_a/commerce/products', {
      method: 'POST',
      headers: { 'idempotency-key': 'prod-1' },
      body: JSON.stringify({ name: 'Внедрение', amountMinor: 1000, currency: 'RUB', sku: 'IMP' }),
    })
    expect(product.status).toBe(201)
    const productBody = (await product.json()) as { id: string }
    const replay = await send(owner, '/workspaces/ws_a/commerce/products', {
      method: 'POST',
      headers: { 'idempotency-key': 'prod-1' },
      body: JSON.stringify({ name: 'Внедрение', amountMinor: 1000, currency: 'RUB', sku: 'IMP' }),
    })
    expect(replay.status).toBe(201)
    expect(((await replay.json()) as { id: string }).id).toBe(productBody.id)
    const conflict = await send(owner, '/workspaces/ws_a/commerce/products', {
      method: 'POST',
      headers: { 'idempotency-key': 'prod-1' },
      body: JSON.stringify({ name: 'Другое', amountMinor: 1000, currency: 'RUB' }),
    })
    expect(conflict.status).toBe(409)

    const quote = await send(owner, '/workspaces/ws_a/commerce/quotes', {
      method: 'POST',
      headers: { 'idempotency-key': 'quote-1' },
      body: JSON.stringify({
        currency: 'RUB',
        customerRef: { type: 'customer', id: 'cust_1' },
        dealRef: { type: 'deal', id: 'deal_9' },
        customerName: 'Север',
        customerEmail: 'north@example.com',
        lines: [{ productId: productBody.id, quantity: 2, unitAmountMinor: 1000 }],
      }),
    })
    expect(quote.status).toBe(201)
    const quoteBody = (await quote.json()) as {
      id: string
      expectedAmountMinor: number
      expectedRevenueType: string
      lineItems: Array<{ amountMinor: number }>
    }
    expect(quoteBody.expectedAmountMinor).toBe(2000)
    expect(quoteBody.expectedRevenueType).toBe('EXPECTED_REVENUE')
    expect(quoteBody.lineItems[0]?.amountMinor).toBe(2000)

    const quoteId = quoteBody.id
    expect(
      (
        await send(owner, `/workspaces/ws_a/commerce/quotes/${quoteId}/request-approval`, {
          method: 'POST',
          headers: { 'idempotency-key': 'req-1' },
          body: '{}',
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await send(owner, `/workspaces/ws_a/commerce/quotes/${quoteId}/approve`, {
          method: 'POST',
          headers: { 'idempotency-key': 'ok-1' },
          body: JSON.stringify({ note: 'согласовано' }),
        })
      ).status,
    ).toBe(200)
    const acceptance = await send(owner, `/workspaces/ws_a/commerce/quotes/${quoteId}/acceptance`, {
      method: 'POST',
      headers: { 'idempotency-key': 'accept-workspace' },
      body: JSON.stringify({ actor: 'Север', documentHash: HASH, confirm: true }),
    })
    expect(acceptance.status).toBe(200)
    expect(
      ((await acceptance.json()) as { acceptance: { documentHash: string } }).acceptance
        .documentHash,
    ).toBe(HASH)

    const invoice = await send(owner, '/workspaces/ws_a/commerce/invoices', {
      method: 'POST',
      headers: { 'idempotency-key': 'inv-1' },
      body: JSON.stringify({ quoteId }),
    })
    expect(invoice.status).toBe(201)
    const invoiceBody = (await invoice.json()) as {
      id: string
      amountMinor: number
      status: string
    }
    expect(invoiceBody.amountMinor).toBe(2000)
    expect(invoiceBody.status).toBe('issued')

    const link = await send(owner, '/workspaces/ws_a/commerce/payment-links', {
      method: 'POST',
      headers: { 'idempotency-key': 'link-1' },
      body: JSON.stringify({ invoiceId: invoiceBody.id }),
    })
    const linkBody = (await link.json()) as {
      id: string
      status: string
      providerConfigured: boolean
    }
    expect(linkBody.status).toBe('provider_not_configured')
    expect(linkBody.providerConfigured).toBe(false)
    const complete = await send(
      owner,
      `/workspaces/ws_a/commerce/payment-links/${linkBody.id}/complete`,
      {
        method: 'POST',
        body: '{}',
      },
    )
    expect(complete.status).toBe(409)
    expect((await complete.json()).error.code).toBe('PROVIDER_NOT_CONFIGURED')

    const payment = await send(owner, '/workspaces/ws_a/commerce/payments', {
      method: 'POST',
      headers: { 'idempotency-key': 'pay-1' },
      body: JSON.stringify({ invoiceId: invoiceBody.id, amountMinor: 2000, currency: 'RUB' }),
    })
    const paymentBody = (await payment.json()) as { id: string; state: string; manual: boolean }
    expect(paymentBody.state).toBe('draft')
    expect(paymentBody.manual).toBe(false)
    const silent = await send(
      owner,
      `/workspaces/ws_a/commerce/payments/${paymentBody.id}/transitions`,
      {
        method: 'POST',
        headers: { 'idempotency-key': 'silent' },
        body: JSON.stringify({ action: 'succeed' }),
      },
    )
    expect(silent.status).toBe(400)
    await send(owner, `/workspaces/ws_a/commerce/payments/${paymentBody.id}/transitions`, {
      method: 'POST',
      headers: { 'idempotency-key': 'issue-1' },
      body: JSON.stringify({ action: 'issue' }),
    })
    const unconfirmed = await send(
      owner,
      `/workspaces/ws_a/commerce/payments/${paymentBody.id}/transitions`,
      {
        method: 'POST',
        headers: { 'idempotency-key': 'manual-no' },
        body: JSON.stringify({ action: 'record_manual_success' }),
      },
    )
    expect(unconfirmed.status).toBe(400)
    expect((await unconfirmed.json()).error.code).toBe('CONFIRMATION_REQUIRED')
    const paid = await send(
      owner,
      `/workspaces/ws_a/commerce/payments/${paymentBody.id}/transitions`,
      {
        method: 'POST',
        headers: { 'idempotency-key': 'manual-yes' },
        body: JSON.stringify({ action: 'record_manual_success', confirm: true }),
      },
    )
    const paidBody = (await paid.json()) as {
      state: string
      manual: boolean
      origin: string
      revenueType: string
    }
    expect(paidBody).toMatchObject({
      state: 'succeeded',
      manual: true,
      origin: 'manual',
      revenueType: 'VERIFIED_PAID_REVENUE',
    })
    const memberRefund = await send(
      member,
      `/workspaces/ws_a/commerce/payments/${paymentBody.id}/transitions`,
      {
        method: 'POST',
        headers: { 'idempotency-key': 'refund-member' },
        body: JSON.stringify({ action: 'refund', confirm: true }),
      },
    )
    expect(memberRefund.status).toBe(403)

    const subscription = await send(owner, '/workspaces/ws_a/commerce/subscriptions', {
      method: 'POST',
      headers: { 'idempotency-key': 'sub-1' },
      body: JSON.stringify({
        subject: 'customer',
        customerRef: { type: 'customer', id: 'cust_1' },
        customerName: 'Север',
        amountMinor: 5000,
        currency: 'RUB',
        interval: 'month',
        status: 'active',
        periodStart: '2026-10-01T00:00:00.000Z',
        periodEnd: '2026-11-01T00:00:00.000Z',
      }),
    })
    expect(subscription.status).toBe(201)
    const plan = await send(owner, '/workspaces/ws_a/commerce/subscriptions', {
      method: 'POST',
      headers: { 'idempotency-key': 'sub-plan' },
      body: JSON.stringify({
        subject: 'aera_plan',
        amountMinor: 5000,
        currency: 'RUB',
        interval: 'month',
        status: 'active',
        periodStart: '2026-10-01T00:00:00.000Z',
        periodEnd: '2026-11-01T00:00:00.000Z',
      }),
    })
    expect(plan.status).toBe(400)
    expect((await plan.json()).error.code).toBe('SUBJECT_REJECTED')

    const floated = await send(owner, '/workspaces/ws_a/commerce/products', {
      method: 'POST',
      headers: { 'idempotency-key': 'float' },
      body: JSON.stringify({ name: 'Дробь', amountMinor: 10.5, currency: 'RUB' }),
    })
    expect(floated.status).toBe(400)

    const overview = await send(
      owner,
      '/workspaces/ws_a/commerce?currency=RUB&from=2026-10-01T00:00:00.000Z&to=2026-11-01T00:00:00.000Z',
    )
    expect(overview.status).toBe(200)
    const overviewBody = (await overview.json()) as {
      contract: string
      analytics: {
        figures: {
          expected: { amountMinor: number; revenueType: string }
          verifiedPaid: { amountMinor: number; revenueType: string }
          refunded: { amountMinor: number | null }
        }
        partial: boolean
        coverage: { quoteInvoice: { numerator: number; denominator: number } | null }
        drilldown: { quoteIds: string[]; invoiceIds: string[]; paymentIds: string[] }
      }
      invoices: { items: unknown[] }
    }
    expect(overviewBody.contract).toBe('customer-commerce.v1')
    expect(overviewBody.analytics.figures.expected.revenueType).toBe('EXPECTED_REVENUE')
    expect(overviewBody.analytics.figures.expected.amountMinor).toBe(2000)
    expect(overviewBody.analytics.figures.verifiedPaid.amountMinor).toBe(2000)
    expect(overviewBody.analytics.figures.refunded.amountMinor).toBeNull()
    expect(overviewBody.analytics.drilldown.quoteIds).toContain(quoteId)
    expect(overviewBody.analytics.drilldown.invoiceIds).toContain(invoiceBody.id)
    expect(JSON.stringify(overviewBody.analytics)).not.toContain('ATTRIBUTED')
    expect(overviewBody.invoices.items.length).toBeGreaterThan(0)

    const emptyOther = await send(other, '/workspaces/ws_b/commerce')
    const emptyBody = (await emptyOther.json()) as {
      products: { items: unknown[] }
      analytics: null
    }
    expect(emptyBody.products.items).toEqual([])
    expect(emptyBody.analytics).toBeNull()

    const tokenResponse = await send(owner, '/workspaces/ws_a/commerce/buyer-tokens', {
      method: 'POST',
      headers: { 'idempotency-key': 'tok-1' },
      body: JSON.stringify({ customerRef: { type: 'customer', id: 'cust_1' } }),
    })
    const token = ((await tokenResponse.json()) as { token: string }).token
    const portal = await send(owner, `/commerce/portal/${token}`)
    expect(portal.status).toBe(200)
    const portalBody = (await portal.json()) as {
      workspaceId: string
      invoices: Array<{ id: string }>
      quotes: unknown[]
    }
    expect(portalBody.workspaceId).toBe('ws_a')
    expect(portalBody.invoices.map((row) => row.id)).toEqual([invoiceBody.id])
    const leaked = await send(owner, `/commerce/portal/${token}?workspaceId=ws_b`)
    expect(leaked.status).toBe(404)
    const missing = await send(owner, '/commerce/portal/not-a-real-token')
    expect(missing.status).toBe(404)

    const accepted = await send(owner, `/commerce/portal/${token}/quotes/${quoteId}/acceptance`, {
      method: 'POST',
      headers: { 'idempotency-key': 'accept-1' },
      body: JSON.stringify({ actor: 'Север', documentHash: HASH, confirm: true }),
    })
    expect(accepted.status).toBe(409)

    await store.addMembership({
      workspaceId: 'ws_b',
      userId: 'owner_a',
      role: 'owner',
      status: 'active',
    })
    const otherInvoice = await send(owner, '/workspaces/ws_b/commerce/invoices', {
      method: 'POST',
      headers: { 'idempotency-key': 'inv-b' },
      body: JSON.stringify({
        currency: 'EUR',
        customerRef: { type: 'customer', id: 'cust_1' },
        customerName: 'Другой',
        lines: [{ description: 'Чужое', quantity: 1, unitAmountMinor: 50 }],
      }),
    })
    expect(otherInvoice.status).toBe(201)
    const portalAgain = await send(owner, `/commerce/portal/${token}`)
    const again = (await portalAgain.json()) as {
      workspaceId: string
      invoices: Array<{ currency: string }>
    }
    expect(again.workspaceId).toBe('ws_a')
    expect(again.invoices.every((row) => row.currency === 'RUB')).toBe(true)
  })
})
