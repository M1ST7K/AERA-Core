import { TestPaymentProvider } from '@aera/billing'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

async function paidFixture() {
  const provider = new TestPaymentProvider('api-payment-secret')
  const now = new Date('2026-09-29T12:00:00.000Z')
  const boot = await bootstrapDemoApi({
    now: () => now,
    corsOrigins: [],
    paymentProvider: provider,
    billingResultUrl: 'https://app.aera.test/billing/result',
  })

  const userId = 'payment_owner'
  const workspaceId = 'payment_ws'
  const trialStart = '2026-09-29T10:00:00.000Z'
  const trialEnd = '2026-10-06T10:00:00.000Z'

  await boot.auth.store.ensureUser({
    id: userId,
    email: 'payment-owner@example.com',
    displayName: 'Payment Owner',
    firstName: 'Payment',
    lastName: 'Owner',
    emailVerifiedAt: trialStart,
    status: 'ACTIVE',
    createdAt: trialStart,
    updatedAt: trialStart,
    disabledAt: null,
  })
  await boot.runtime.store.createOwnedWorkspace(
    {
      id: workspaceId,
      name: 'Payment Workspace',
      status: 'active',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: 1,
    },
    userId,
  )
  await boot.runtime.store.claimTrialGrant({
    id: 'payment_trial',
    userId,
    workspaceId,
    startedAt: trialStart,
    endsAt: trialEnd,
    source: 'FIRST_INTEGRATION_ACTIVATED',
    createdAt: trialStart,
  })
  await boot.billing.syncTrialSubscription({
    workspaceId,
    trialStart,
    trialEnd,
    status: 'TRIALING',
    at: new Date(trialStart),
  })
  const session = await boot.auth.issueSession(userId, 'payment-api-test')
  return {
    ...boot,
    provider,
    workspaceId,
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    },
  }
}

describe('payment HTTP lifecycle', () => {
  it('allows Idempotency-Key in checkout CORS preflight', async () => {
    const boot = await bootstrapDemoApi({
      corsOrigins: ['https://app.aera.test'],
      paymentProvider: new TestPaymentProvider('api-payment-secret'),
      billingResultUrl: 'https://app.aera.test/billing/result',
    })
    const response = await boot.app.request('/v1/workspaces/ws_1/billing/checkout', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.aera.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type,idempotency-key',
      },
    })

    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-headers')?.toLowerCase()).toContain(
      'idempotency-key',
    )
  })

  it('does not activate from checkout/result and activates only after verified webhook', async () => {
    const fixture = await paidFixture()
    const checkoutResponse = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/checkout`,
      {
        method: 'POST',
        headers: { ...fixture.headers, 'idempotency-key': 'api-checkout-1' },
        body: JSON.stringify({
          planCode: 'BUSINESS',
          billingPeriod: 'MONTH',
          addons: { crmSlots: 3 },
        }),
      },
    )
    expect(checkoutResponse.status).toBe(201)
    const checkout = (await checkoutResponse.json()) as {
      id: string
      status: string
      amountMinor: number
      redirectUrl: string | null
    }
    expect(checkout).toMatchObject({
      status: 'PROVIDER_PENDING',
      amountMinor: 1_048_000,
    })
    expect((await fixture.billing.workspaceState(fixture.workspaceId)).subscription?.status).toBe(
      'TRIALING',
    )

    const beforeWebhook = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/checkout/${checkout.id}/status`,
      { headers: fixture.headers },
    )
    expect(await beforeWebhook.json()).toMatchObject({ status: 'PROVIDER_PENDING' })

    const signed = fixture.provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: 'api_evt_paid_1',
      workspaceId: fixture.workspaceId,
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'api_pay_1',
      providerAttemptId: 'api_attempt_1',
      providerInvoiceId: 'api_invoice_1',
      documentUrl: 'https://payments.aera.invalid/invoice/api-1',
      amountMinor: 1_048_000,
      currency: 'RUB',
      providerCustomerId: 'api_customer_1',
      providerSubscriptionId: 'api_provider_sub_1',
      periodStart: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    })
    const webhookResponse = await fixture.app.request('/v1/webhooks/payment-provider', {
      method: 'POST',
      headers: signed.headers as Record<string, string>,
      body: signed.rawBody,
    })
    expect(webhookResponse.status).toBe(200)
    expect(await webhookResponse.json()).toMatchObject({
      accepted: true,
      duplicate: false,
      processed: true,
    })

    const afterWebhook = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/checkout/${checkout.id}/status`,
      { headers: fixture.headers },
    )
    expect(await afterWebhook.json()).toMatchObject({ status: 'SUCCEEDED' })
    expect((await fixture.billing.workspaceState(fixture.workspaceId)).subscription).toMatchObject({
      status: 'ACTIVE',
      planId: 'plan_business',
    })

    const effective = await fixture.app.request(
      `/v1/me/entitlements?workspaceId=${fixture.workspaceId}`,
      { headers: fixture.headers },
    )
    expect(await effective.json()).toMatchObject({
      accessMode: 'FULL',
      values: {
        'crm.integrations.max': 4,
        'team.maxMembers': 5,
        'history.days': 90,
        'api.enabled': false,
      },
    })

    const history = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/payments`,
      { headers: fixture.headers },
    )
    expect(await history.json()).toMatchObject({
      payments: [
        {
          providerPaymentId: 'api_pay_1',
          amountMinor: 1_048_000,
          status: 'SUCCEEDED',
        },
      ],
    })
  })

  it('reuses the same checkout for the same idempotency key', async () => {
    const fixture = await paidFixture()
    const init = {
      method: 'POST',
      headers: { ...fixture.headers, 'idempotency-key': 'same-key' },
      body: JSON.stringify({
        planCode: 'START',
        billingPeriod: 'MONTH',
        addons: { crmSlots: 0 },
      }),
    } as const

    const first = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/checkout`,
      init,
    )
    const second = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/checkout`,
      init,
    )
    expect(first.status).toBe(201)
    expect(second.status).toBe(201)
    expect((await first.json()).id).toBe((await second.json()).id)
  })

  it('fails closed when the payment provider is not configured', async () => {
    const now = new Date('2026-09-29T12:00:00.000Z')
    const boot = await bootstrapDemoApi({
      now: () => now,
      corsOrigins: [],
      billingResultUrl: 'https://app.aera.test/billing/result',
    })
    const userId = 'no_provider_owner'
    const workspaceId = 'no_provider_ws'
    const at = '2026-09-29T10:00:00.000Z'

    await boot.auth.store.ensureUser({
      id: userId,
      email: 'no-provider@example.com',
      displayName: 'No Provider',
      firstName: 'No',
      lastName: 'Provider',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    await boot.runtime.store.createOwnedWorkspace(
      {
        id: workspaceId,
        name: 'No Provider',
        status: 'active',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
        expectedBusinessSources: 1,
      },
      userId,
    )
    await boot.billing.syncTrialSubscription({
      workspaceId,
      trialStart: at,
      trialEnd: '2026-10-06T10:00:00.000Z',
      status: 'TRIALING',
      at: new Date(at),
    })
    const session = await boot.auth.issueSession(userId, 'no-provider-test')
    const response = await boot.app.request(`/v1/workspaces/${workspaceId}/billing/checkout`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        'content-type': 'application/json',
        'idempotency-key': 'no-provider',
      },
      body: JSON.stringify({
        planCode: 'START',
        billingPeriod: 'MONTH',
        addons: { crmSlots: 0 },
      }),
    })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: { code: 'PAYMENT_PROVIDER_UNCONFIGURED' },
    })
  })
  it('applies change-plan only after the provider configuration webhook', async () => {
    const fixture = await paidFixture()
    const checkoutResponse = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/checkout`,
      {
        method: 'POST',
        headers: { ...fixture.headers, 'idempotency-key': 'activate-before-change' },
        body: JSON.stringify({
          planCode: 'START',
          billingPeriod: 'MONTH',
          addons: { crmSlots: 0 },
        }),
      },
    )
    const checkout = (await checkoutResponse.json()) as { id: string }
    const paid = fixture.provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: 'api_evt_activate_change',
      workspaceId: fixture.workspaceId,
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'api_pay_activate_change',
      providerAttemptId: 'api_attempt_activate_change',
      providerInvoiceId: null,
      documentUrl: null,
      amountMinor: 299_000,
      currency: 'RUB',
      providerCustomerId: 'api_customer_change',
      providerSubscriptionId: 'api_provider_sub_change',
      periodStart: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    })
    expect(
      (
        await fixture.app.request('/v1/webhooks/payment-provider', {
          method: 'POST',
          headers: paid.headers as Record<string, string>,
          body: paid.rawBody,
        })
      ).status,
    ).toBe(200)

    const changeResponse = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/subscription/change-plan`,
      {
        method: 'POST',
        headers: { ...fixture.headers, 'idempotency-key': 'api-change-business' },
        body: JSON.stringify({
          planCode: 'BUSINESS',
          billingPeriod: 'MONTH',
          addons: { crmSlots: 1 },
          keepIntegrationIds: [],
        }),
      },
    )
    expect(changeResponse.status).toBe(202)
    const change = (await changeResponse.json()) as {
      id: string
      mode: string
      status: string
      targetTotalCrmSlots: number
    }
    expect(change).toMatchObject({
      mode: 'IMMEDIATE',
      status: 'PROVIDER_ACCEPTED',
      targetTotalCrmSlots: 2,
    })

    const before = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/summary`,
      { headers: fixture.headers },
    )
    expect(await before.json()).toMatchObject({
      currentPlan: { code: 'START' },
      crm: { purchasedTotal: 1 },
      pendingChange: { id: change.id, status: 'PROVIDER_ACCEPTED' },
    })

    const changed = fixture.provider.signedWebhook({
      type: 'subscription.configuration_changed',
      providerEventId: 'api_evt_configuration_changed',
      workspaceId: fixture.workspaceId,
      changeRequestId: change.id,
      providerSubscriptionId: 'api_provider_sub_change',
      planId: 'plan_business',
      planPriceId: 'price_business_rub_month_20260929',
      crmAddonPriceId: 'crm_addon_plus_1_rub_month_20260929',
      extraCrmSlots: 1,
      currentPeriodStart: '2026-09-29T12:05:00.000Z',
      currentPeriodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-30T12:00:00.000Z',
    })
    const webhook = await fixture.app.request('/v1/webhooks/payment-provider', {
      method: 'POST',
      headers: changed.headers as Record<string, string>,
      body: changed.rawBody,
    })
    expect(webhook.status).toBe(200)

    const after = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/summary`,
      { headers: fixture.headers },
    )
    expect(await after.json()).toMatchObject({
      currentPlan: { code: 'BUSINESS' },
      crm: { purchasedTotal: 2, extraPurchased: 1 },
      pendingChange: null,
    })
  })

  it('keeps billing endpoints owner-only at the API boundary', async () => {
    const fixture = await paidFixture()
    const adminId = 'payment_admin'
    const at = '2026-09-29T10:00:00.000Z'
    await fixture.auth.store.ensureUser({
      id: adminId,
      email: 'payment-admin@example.com',
      displayName: 'Payment Admin',
      firstName: 'Payment',
      lastName: 'Admin',
      emailVerifiedAt: at,
      status: 'ACTIVE',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
    await fixture.runtime.store.addMembership({
      workspaceId: fixture.workspaceId,
      userId: adminId,
      role: 'admin',
      status: 'active',
      createdAt: at,
      joinedAt: at,
    })
    const session = await fixture.auth.issueSession(adminId, 'payment-admin-test')
    const headers = {
      authorization: `Bearer ${session.accessToken}`,
      'content-type': 'application/json',
    }

    const summary = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/summary`,
      { headers },
    )
    expect(summary.status).toBe(403)

    const history = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/payments`,
      { headers },
    )
    expect(history.status).toBe(403)

    const change = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/subscription/change-plan`,
      {
        method: 'POST',
        headers: { ...headers, 'idempotency-key': 'admin-change-denied' },
        body: JSON.stringify({
          planCode: 'BUSINESS',
          billingPeriod: 'MONTH',
          addons: { crmSlots: 0 },
          keepIntegrationIds: [],
        }),
      },
    )
    expect(change.status).toBe(403)
  })

  it('exposes Billing Center summary and owner-only pending plan changes', async () => {
    const fixture = await paidFixture()
    const checkoutResponse = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/checkout`,
      {
        method: 'POST',
        headers: { ...fixture.headers, 'idempotency-key': 'billing-ui-start' },
        body: JSON.stringify({
          planCode: 'START',
          billingPeriod: 'MONTH',
          addons: { crmSlots: 0 },
        }),
      },
    )
    const checkout = (await checkoutResponse.json()) as { id: string }
    const paid = fixture.provider.signedWebhook({
      type: 'payment.succeeded',
      providerEventId: 'billing_ui_paid',
      workspaceId: fixture.workspaceId,
      checkoutAttemptId: checkout.id,
      providerPaymentId: 'billing_ui_payment',
      providerAttemptId: 'billing_ui_attempt',
      providerInvoiceId: null,
      documentUrl: null,
      amountMinor: 299_000,
      currency: 'RUB',
      providerCustomerId: 'billing_ui_customer',
      providerSubscriptionId: 'billing_ui_subscription',
      periodStart: '2026-09-29T12:05:00.000Z',
      periodEnd: '2026-10-29T12:05:00.000Z',
      occurredAt: '2026-09-29T12:05:00.000Z',
    })
    expect(
      (
        await fixture.app.request('/v1/webhooks/payment-provider', {
          method: 'POST',
          headers: paid.headers as Record<string, string>,
          body: paid.rawBody,
        })
      ).status,
    ).toBe(200)

    const before = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing`,
      { headers: fixture.headers },
    )
    expect(before.status).toBe(200)
    expect(await before.json()).toMatchObject({
      providerConfigured: true,
      currentPlan: { id: 'plan_start', code: 'START', name: 'Start' },
      amountMinor: 299_000,
      crm: { included: 1, purchasedTotal: 1, extraPurchased: 0, used: 0 },
      pendingChange: null,
    })

    const change = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing/subscription/change-plan`,
      {
        method: 'POST',
        headers: { ...fixture.headers, 'idempotency-key': 'billing-ui-upgrade' },
        body: JSON.stringify({
          planCode: 'BUSINESS',
          billingPeriod: 'MONTH',
          addons: { crmSlots: 1 },
          keepIntegrationIds: [],
        }),
      },
    )
    expect(change.status).toBe(202)
    expect(await change.json()).toMatchObject({
      mode: 'IMMEDIATE',
      status: 'PROVIDER_ACCEPTED',
      targetPlanId: 'plan_business',
      targetTotalCrmSlots: 2,
    })

    const pending = await fixture.app.request(
      `/v1/workspaces/${fixture.workspaceId}/billing`,
      { headers: fixture.headers },
    )
    expect(await pending.json()).toMatchObject({
      currentPlan: { code: 'START' },
      pendingChange: {
        mode: 'IMMEDIATE',
        targetPlanId: 'plan_business',
        targetPlan: { id: 'plan_business', code: 'BUSINESS', name: 'Business' },
        targetTotalCrmSlots: 2,
      },
    })

    await fixture.auth.store.ensureUser({
      id: 'billing_member',
      email: 'billing-member@example.com',
      displayName: 'Billing Member',
      firstName: 'Billing',
      lastName: 'Member',
      emailVerifiedAt: '2026-09-29T10:00:00.000Z',
      status: 'ACTIVE',
      createdAt: '2026-09-29T10:00:00.000Z',
      updatedAt: '2026-09-29T10:00:00.000Z',
      disabledAt: null,
    })
    await fixture.runtime.store.addMembership({
      workspaceId: fixture.workspaceId,
      userId: 'billing_member',
      role: 'member',
    })
    const memberSession = await fixture.auth.issueSession('billing_member', 'billing-ui-member')
    const memberHeaders = {
      authorization: `Bearer ${memberSession.accessToken}`,
      'content-type': 'application/json',
    }

    expect(
      (
        await fixture.app.request(`/v1/workspaces/${fixture.workspaceId}/billing`, {
          headers: memberHeaders,
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fixture.app.request(
          `/v1/workspaces/${fixture.workspaceId}/billing/subscription/change-plan`,
          {
            method: 'POST',
            headers: { ...memberHeaders, 'idempotency-key': 'member-change' },
            body: JSON.stringify({
              planCode: 'PRO',
              billingPeriod: 'MONTH',
              addons: { crmSlots: 0 },
              keepIntegrationIds: [],
            }),
          },
        )
      ).status,
    ).toBe(403)
  })

})
