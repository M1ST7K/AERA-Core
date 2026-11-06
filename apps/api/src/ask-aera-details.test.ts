import type { CanonicalRecord } from '@aera/domain'
import { describe, expect, it } from 'vitest'

import { businessDetails } from './ask-aera-details'

const at = new Date('2026-11-06T06:00:00.000Z')
const base = {
  workspaceId: 'ws_1',
  connectionId: 'conn_1',
  mappingVersion: 1,
  identifiers: [],
  crossReferences: [],
  presentFields: [],
  deleted: false,
  provenance: { provider: 'test', connectorVersion: '1' },
} as const

function record(
  partial: Partial<CanonicalRecord> & Pick<CanonicalRecord, 'id' | 'canonicalType'>,
): CanonicalRecord {
  return {
    ...base,
    source: { providerEntityType: partial.canonicalType, providerEntityId: partial.id },
    attributes: {},
    relations: {},
    occurredAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...partial,
  }
}

const customer = record({
  id: 'c1',
  canonicalType: 'customer',
  attributes: { displayLabel: 'Анна Иванова' },
})
const product = record({
  id: 'p1',
  canonicalType: 'product_or_service',
  attributes: { displayLabel: 'Маникюр' },
})
const paid = record({
  id: 'pay1',
  canonicalType: 'payment',
  attributes: { amount: { amountMinor: 450_000, currency: 'RUB' }, direction: 'incoming' },
  relations: { customer: customer.source },
})
const ownTransfer = record({
  id: 'pay2',
  canonicalType: 'payment',
  attributes: { amount: { amountMinor: 1_000_000, currency: 'RUB' }, direction: 'incoming' },
  relations: { customer: customer.source },
})
const openDeal = record({
  id: 'd1',
  canonicalType: 'opportunity',
  state: 'qualified',
  occurredAt: '2026-10-20T10:00:00.000Z',
  attributes: {
    displayLabel: 'Сделка 00385',
    expectedValue: { amountMinor: 490_000, currency: 'RUB' },
    utm: { source: 'yandex' },
  },
  relations: { customer: customer.source, product: product.source },
})

describe('businessDetails', () => {
  it('names customers, open deals, products and channels with real amounts', () => {
    const lines = businessDetails({
      records: [customer, product, paid, ownTransfer, openDeal],
      decisions: [
        {
          workspaceId: 'ws_1',
          paymentId: 'pay2',
          kind: 'not_customer',
          outcomeRecordId: null,
          decidedBy: 'u',
          decidedAt: at.toISOString(),
        },
      ],
      at,
      days: 30,
      locale: 'ru',
    }).join('\n')
    expect(lines).toContain('Анна Иванова — 4')
    expect(lines).toMatch(/Анна Иванова — 4\s?500\s?₽, 1/)
    expect(lines).toContain('Сделка 00385 — Анна Иванова')
    expect(lines).toMatch(/— 16$/m)
    expect(lines).toContain('Маникюр')
    expect(lines).toContain('yandex')
    // A payment marked as not from a customer is not counted.
    expect(lines).not.toMatch(/14\s?500/)
  })

  it('returns nothing for an empty workspace', () => {
    expect(businessDetails({ records: [], at, days: 30, locale: 'ru' })).toEqual([])
  })
})
