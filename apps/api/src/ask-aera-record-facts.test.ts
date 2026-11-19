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

  it('counts every stored record by state, stage and month, and lists all of a named client', () => {
    const connections = [{ id: 'crm', displayName: 'amoCRM', workspaceId: 'ws' }] as Connection[]
    const client = rec({
      id: 'c1',
      canonicalType: 'customer',
      attributes: { displayLabel: 'ИП Соколов' },
    })
    const deals = Array.from({ length: 300 }, (_, i) =>
      rec({
        id: `d${i}`,
        canonicalType: 'opportunity',
        state: i % 3 === 0 ? 'completed' : 'committed',
        occurredAt: i % 2 ? '2026-10-10T10:00:00.000Z' : '2026-11-05T10:00:00.000Z',
        attributes: {
          displayLabel: `Сделка ${i}`,
          expectedValue: { amountMinor: 100_00, currency: 'RUB' },
          funnelStage: {
            pipelineId: 'p',
            stageId: 's',
            observedAt: '2026-11-05T10:00:00.000Z',
            pipelineName: 'Продажи',
            stageName: 'Переговоры',
          },
        },
        relations:
          i < 2 ? { customer: { providerEntityType: 'customer', providerEntityId: 'c1' } } : {},
      }),
    )
    const text = recordFactsText({
      records: [client, ...deals],
      connections,
      question: 'Что по Соколову?',
      at: AT,
    })
    // Totals cover all 300 deals, not a capped sample.
    expect(text).toContain('- deals committed: 200, 20 000 ₽')
    expect(text).toContain('- deals completed: 100, 10 000 ₽')
    expect(text).toContain('- Продажи → Переговоры: 200, 20 000 ₽')
    expect(text).toContain('- 2026-11: created 150, completed 50 (5 000 ₽)')
    expect(text).toContain('- 2026-10: created 150, completed 50 (5 000 ₽)')
    expect(text).toContain('Everything linked to «ИП Соколов» (2 records):')
  })

  it('masks a client label that is an email or phone, keeps deal labels and amounts', () => {
    const connections = [{ id: 'crm', displayName: 'amoCRM', workspaceId: 'ws' }] as Connection[]
    const byPhone = rec({
      id: 'c_phone',
      canonicalType: 'customer',
      attributes: { displayLabel: 'Иван +7 903 555-66-77' },
    })
    const byMail = rec({
      id: 'c_mail',
      canonicalType: 'lead',
      attributes: { displayLabel: 'Иван lead@example.ru' },
    })
    const deal = rec({
      id: 'd_num',
      canonicalType: 'opportunity',
      state: 'committed',
      attributes: {
        displayLabel: 'Заказ 2026-11-05 Иван',
        expectedValue: { amountMinor: 1_250_000_000, currency: 'RUB' },
      },
      relations: { customer: { providerEntityType: 'customer', providerEntityId: 'c_phone' } },
    })
    const text = recordFactsText({
      records: [byPhone, byMail, deal],
      connections,
      question: 'Иван',
      at: AT,
    })
    expect(text).not.toContain('555-66-77')
    expect(text).not.toContain('lead@example.ru')
    expect(text).toContain('Иван [phone]')
    expect(text).toContain('[email]')
    expect(text).toContain('Заказ 2026-11-05 Иван')
  })
})
