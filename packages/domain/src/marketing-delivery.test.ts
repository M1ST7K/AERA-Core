import { assertMarketingEmailEnqueue } from './marketing-delivery'
import { describe, expect, it } from 'vitest'
import { marketingDeliverySummary, type MarketingEmailDelivery } from './marketing-delivery'

const row: MarketingEmailDelivery = {
  effectId: 'effect',
  resourceId: 'mail',
  contactId: 'contact',
  recipient: 'synthetic@example.invalid',
  subject: 'Synthetic',
  body: 'Disposable',
  status: 'queued',
  providerAcceptanceId: null,
  attempts: 0,
  error: null,
  createdAt: '2026-10-24T00:00:00.000Z',
  updatedAt: '2026-10-24T00:00:00.000Z',
}

describe('marketing recipient acceptance authority', () => {
  it('never treats an empty or queued audience as sent', () => {
    expect(marketingDeliverySummary([])).toMatchObject({ status: 'not_configured', sent: false })
    expect(marketingDeliverySummary([row])).toMatchObject({
      status: 'queued',
      sent: false,
      intended: 1,
    })
  })
  it('requires every intended recipient acceptance and exposes partial and uncertain results', () => {
    const accepted = { ...row, status: 'accepted' as const, providerAcceptanceId: 'provider_1' }
    const failed = {
      ...row,
      contactId: 'other',
      status: 'failed' as const,
      error: 'provider rejected',
    }
    expect(marketingDeliverySummary([accepted, failed])).toMatchObject({
      status: 'partial',
      sent: false,
      accepted: 1,
      failed: 1,
      intended: 2,
    })
    expect(
      marketingDeliverySummary([accepted, { ...accepted, providerAcceptanceId: null }]),
    ).toMatchObject({ status: 'partial', sent: false, uncertain: 1 })
    expect(marketingDeliverySummary([{ ...accepted, providerAcceptanceId: '' }])).toMatchObject({
      status: 'uncertain',
      sent: false,
    })
    expect(marketingDeliverySummary([accepted])).toMatchObject({ status: 'accepted', sent: true })
  })
})

it('refuses corrupt initial ledger rows before persistence', () => {
  const effect = {
    id: row.effectId,
    resourceId: row.resourceId,
    action: 'marketing_email.send' as const,
    idempotencyKey: 'key',
    status: 'queued' as const,
    confirmation: 'SEND' as const,
    actorId: 'owner',
    auditId: 'audit',
    providerEventId: null,
    createdAt: row.createdAt,
  }
  expect(() => assertMarketingEmailEnqueue(effect, [row])).not.toThrow()
  expect(() => assertMarketingEmailEnqueue(effect, [])).toThrow()
  expect(() => assertMarketingEmailEnqueue(effect, [row, row])).toThrow()
  expect(() => assertMarketingEmailEnqueue(effect, [{ ...row, effectId: 'wrong' }])).toThrow()
  expect(() =>
    assertMarketingEmailEnqueue(effect, [
      { ...row, status: 'accepted', providerAcceptanceId: 'forged' },
    ]),
  ).toThrow()
})
