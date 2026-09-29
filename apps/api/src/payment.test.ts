import { SignedTestPaymentProvider } from '@aera/billing'
import { MVP_ENTITLEMENTS, type Workspace } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

describe('payment HTTP lifecycle', () => {
  it('activates paid access only from a verified webhook, never from checkout redirect', async () => {
    const provider = new SignedTestPaymentProvider('api-payment-secret')
    const boot = await bootstrapDemoApi({
      now: () => new Date('2026-09-29T12:00:00.000Z'),
      corsOrigins: [],
      paymentProvider: provider,
      paymentReturnUrl: 'https://aera.example/billing/result',
    })

    const userId = 'payment_http_user'
    const workspaceId = 'payment_http_ws'
    await boot.auth.store.ensureUser({
      id: userId,
      email: 'payment-http@example.com',
      displayName: 'Payment HTTP',
      firstName: 'Payment',
      lastName: 'HTTP',
      emailVerifiedAt: '2026-09-29T11:00:00.000Z',
      status: 'ACTIVE',
      createdAt: '2026-09-29T11:00:00.000Z',
      updatedAt: '2026-09-29T11:00:00.000Z',
      disabledAt: null,
    })
    const workspace: Workspace = {
      id: workspaceId,
      name: 'Payment HTTP Workspace',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    }
    await boot.runtime.store.createOwnedWorkspace(workspace, userId)
    const session = await boot.auth.issueSession(userId, 'desktop')
    const headers = {
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    }

    const checkoutResponse = await boot.app.request(
      `/v1/workspaces/${workspaceId}/billing/checkout`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ planCode: 'BUSINESS', amountMinor: 1 }),
      },
    )
    expect(checkoutResponse.status).toBe(201)
    const checkout = (await checkoutResponse.json()) as {
      id: string
      amountMinor: number
      status: string
      redirectUrl: string | null
    }
    expect(checkout.amountMinor).toBe(699_000)
    expect(checkout.status).toBe('REDIRECTED')
    expect(checkout.redirectUrl).toContain(encodeURIComponent(checkout.id))

    const before = await boot.app.request(
      `/v1/workspaces/${workspaceId}/billing/checkout/${checkout.id}/status`,
      { headers },
    )
    expect((await before.json()).status).toBe('REDIRECTED')
    expect((await boot.billing.workspaceState(workspaceId)).subscription).toBeNull()

    const event = {
      id: 'api_payment_event_success_1',
      type: 'checkout.succeeded' as const,
      workspaceId,
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'api_provider_payment_1',
      providerInvoiceId: 'api_provider_invoice_1',
      providerAttemptId: 'api_provider_attempt_1',
      providerCustomerId: 'api_customer_1',
      providerSubscriptionId: 'api_subscription_1',
      amountMinor: 699_000,
      currency: 'RUB' as const,
      currentPeriodStart: '2026-09-29T12:05:00.000Z',
      currentPeriodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    }
    const signed = provider.sign(event)

    const webhook = await boot.app.request('/v1/webhooks/payment-provider', {
      method: 'POST',
      headers: signed.headers as Record<string, string>,
      body: signed.rawBody,
    })
    expect(webhook.status).toBe(200)
    expect(await webhook.json()).toMatchObject({
      accepted: true,
      processed: true,
      duplicate: false,
    })

    const after = await boot.app.request(
      `/v1/workspaces/${workspaceId}/billing/checkout/${checkout.id}/status`,
      { headers },
    )
    expect((await after.json()).status).toBe('SUCCEEDED')

    const bootstrap = await boot.app.request(`/v1/bootstrap?workspaceId=${workspaceId}`, {
      headers,
    })
    expect(bootstrap.status).toBe(200)
    const state = (await bootstrap.json()) as {
      subscription: { status: string; planId: string | null } | null
      entitlements: { accessMode: string } | null
    }
    expect(state.subscription).toMatchObject({ status: 'ACTIVE', planId: 'plan_business' })
    expect(state.entitlements?.accessMode).toBe('FULL')

    const replay = await boot.app.request('/v1/webhooks/payment-provider', {
      method: 'POST',
      headers: signed.headers as Record<string, string>,
      body: signed.rawBody,
    })
    expect(await replay.json()).toMatchObject({
      accepted: true,
      processed: true,
      duplicate: true,
    })
  })
})
