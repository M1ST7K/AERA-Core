import type { CanonicalRecord, Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { recordFactsText } from './ask-aera-record-facts'

const AT = new Date('2026-11-11T10:00:00.000Z')

function rec(
  partial: Partial<CanonicalRecord> & Pick<CanonicalRecord, 'id' | 'canonicalType'>,
): CanonicalRecord {
  return {
    workspaceId: 'ws',
    connectionId: 'crm',
    source: { providerEntityType: partial.canonicalType, providerEntityId: partial.id },
    mappingVersion: 1,
    attributes: {},
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt: '2026-11-05T10:00:00.000Z',
    updatedAt: '2026-11-05T10:00:00.000Z',
    deleted: false,
    provenance: { provider: 'x', connectorVersion: '1' },
    ...partial,
  }
}

describe('Ask record facts across integrations', () => {
  it('lists open deals, clients by confirmed payments and records the question names', () => {
    const connections = [{ id: 'crm', displayName: 'amoCRM', workspaceId: 'ws' }] as Connection[]
    const client = rec({
      id: 'c1',
      canonicalType: 'customer',
      attributes: { displayLabel: 'ООО Ромашка' },
    })
    const deal = rec({
      id: 'd1',
      canonicalType: 'opportunity',
      state: 'committed',
      nativeStatus: 'Переговоры',
      attributes: {
        displayLabel: 'Поставка кофе',
        expectedValue: { amountMinor: 12_000_000, currency: 'RUB' },
      },
      relations: { customer: { providerEntityType: 'customer', providerEntityId: 'c1' } },
    })
    const paid = rec({
      id: 'p1',
      canonicalType: 'payment',
      attributes: {
        amount: { amountMinor: 5_000_000, currency: 'RUB' },
        confirmed: true,
        direction: 'incoming',
      },
      relations: { customer: { providerEntityType: 'customer', providerEntityId: 'c1' } },
    })
    const unconfirmed = rec({
      id: 'p2',
      canonicalType: 'payment',
      attributes: { amount: { amountMinor: 9_900_000, currency: 'RUB' }, confirmed: false },
      relations: { customer: { providerEntityType: 'customer', providerEntityId: 'c1' } },
    })
    const gone = rec({ id: 'd2', canonicalType: 'opportunity', state: 'created', deleted: true })
    const text = recordFactsText({
      records: [client, deal, paid, unconfirmed, gone],
      connections,
      question: 'Что по сделке с Ромашкой?',
      at: AT,
    })
    expect(text).toContain('amoCRM: payment 2, client 1, deal 1')
    expect(text).toContain('Open deals/orders/bookings: 1.')
    expect(text).toContain(
      'deal «Поставка кофе», status «Переговоры», expected 120 000 ₽, client «ООО Ромашка»',
    )
    // Only the confirmed payment counts towards the client's paid total.
    expect(text).toContain('1. «ООО Ромашка» (amoCRM): 50 000 ₽, payments 1')
    expect(text).toContain('Records matching the question')
    expect(text).toContain('unconfirmed amount 99 000 ₽')
  })
})
