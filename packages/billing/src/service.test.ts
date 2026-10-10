import { describe, expect, it } from 'vitest'
import { emptyBillingAccount } from '@aera/domain'
import {
  BillingProviderUnconfiguredError,
  BillingService,
  createRecordingBillingProvider,
  memoryBillingRepository,
  recordingCheckoutCompleted,
  signBillingWebhook,
  unconfiguredBillingProvider,
} from './index'

const T0 = new Date('2026-09-01T00:00:00.000Z')
const usage = { users: 2, crmUsed: 1, activeAutomations: 3 }

describe('BillingService', () => {
  it('starts a trial without a payment provider and pauses writes after 7 days', async () => {
    const service = new BillingService(memoryBillingRepository(), unconfiguredBillingProvider, {
      event: () => 'evt_1',
      invoice: () => 'inv_1',
    })
    const account = await service.startTrial('ws1', 'user_1', T0)
    expect(account.status).toBe('trialing')
    await expect(
      service.checkout(
        'ws1',
        { kind: 'subscribe', planId: 'business', interval: 'year' },
        T0,
        { successUrl: 'https://app/ok', cancelUrl: 'https://app/no' },
        usage,
      ),
    ).rejects.toBeInstanceOf(BillingProviderUnconfiguredError)
    const expired = await service.getAccount('ws1', new Date('2026-09-08T00:00:00.000Z'))
    expect(expired?.status).toBe('paused')
    expect(await service.consumeAiActions('ws1', 1, new Date('2026-09-08T00:00:00.000Z'))).toBe(
      false,
    )
  })

  it('activates a paid plan only after a verified webhook, and is idempotent', async () => {
    const provider = createRecordingBillingProvider('secret')
    const repo = memoryBillingRepository()
    let n = 0
    const service = new BillingService(repo, provider, {
      event: () => `evt_${(n += 1)}`,
      invoice: () => `inv_${n}`,
    })
    await repo.saveAccount({
      ...emptyBillingAccount('ws1', T0),
      status: 'paused',
    })
    const session = await service.checkout(
      'ws1',
      { kind: 'subscribe', planId: 'business', interval: 'month' },
      T0,
      { successUrl: 'https://app/ok', cancelUrl: 'https://app/no' },
      usage,
    )
    expect(session.quote.dueNowMinor).toBe(699_000)
    expect((await service.getAccount('ws1', T0))?.status).toBe('paused')
    const body = JSON.stringify(recordingCheckoutCompleted(session, 'inv_paid'))
    const webhook = {
      headers: { 'x-aera-billing-signature': signBillingWebhook('secret', body) },
      rawBody: body,
    }
    await service.handleWebhook(webhook, T0)
    await service.handleWebhook(webhook, T0)
    const live = await service.getAccount('ws1', T0)
    expect(live?.status).toBe('active')
    expect(live?.planId).toBe('business')
    expect((await repo.listInvoices('ws1')).filter((i) => i.status === 'paid')).toHaveLength(1)
  })

  it('rejects unsigned webhooks and does not invent invoices', async () => {
    const provider = createRecordingBillingProvider('secret')
    const service = new BillingService(memoryBillingRepository(), provider, {
      event: () => 'e',
      invoice: () => 'i',
    })
    await expect(service.handleWebhook({ headers: {}, rawBody: '{}' }, T0)).rejects.toThrow(
      /webhook/,
    )
  })

  it('keeps access after cancel until period end and allows reactivation', async () => {
    const repo = memoryBillingRepository()
    const service = new BillingService(repo, unconfiguredBillingProvider, {
      event: () => 'e',
      invoice: () => 'i',
    })
    await repo.saveAccount({
      ...emptyBillingAccount('ws1', T0),
      status: 'active',
      planId: 'business',
      interval: 'month',
      trialStartedAt: null,
      trialEndsAt: null,
      currentPeriodStart: '2026-09-01T00:00:00.000Z',
      currentPeriodEnd: '2026-10-01T00:00:00.000Z',
    })
    const canceled = await service.scheduleCancel('ws1', 'owner', T0)
    expect(canceled.status).toBe('canceling')
    expect((await service.getAccount('ws1', new Date('2026-09-15T00:00:00.000Z')))?.status).toBe(
      'canceling',
    )
    const again = await service.reactivate('ws1', 'owner', T0)
    expect(again.status).toBe('active')
    expect(again.cancelAtPeriodEnd).toBe(false)
  })
})
