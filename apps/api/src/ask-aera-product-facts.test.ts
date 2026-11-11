import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearProductFactsCache,
  loadProductFacts,
  moyskladMoment,
  productFactsText,
  productQuestion,
  saleLine,
  type AskProductFactsReader,
} from './ask-aera-product-facts'

const AT = new Date('2026-11-11T10:00:00.000Z')
const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'
const P3 = '33333333-3333-4333-8333-333333333333'
const D1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const D2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const D3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const R1 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const ref = (id: string, kind = 'product') => ({
  meta: { href: `https://api.moysklad.ru/api/remap/1.2/entity/${kind}/${id}?expand=x` },
})

function reader(
  collections: Record<string, Array<Record<string, unknown>>>,
  positions: Record<string, Array<Record<string, unknown>>>,
): AskProductFactsReader & { reads: string[] } {
  const reads: string[] = []
  return {
    reads,
    openCollectionForAsk: async (q) => {
      reads.push(q.collection)
      const rows = collections[q.collection]
      return rows
        ? { rows: rows.map((value) => ({ id: String(value['id']), value })), more: false }
        : null
    },
    openPositionsForAsk: async (q) => {
      if (!collections[q.collection]) return null
      return q.documentIds.flatMap((documentId) =>
        (positions[documentId] ?? []).map((value) => ({ documentId, value })),
      )
    },
  }
}

describe('Ask product facts from the MoySklad archive', () => {
  beforeEach(() => clearProductFactsCache())

  it('parses Moscow provider time and discounted line revenue', () => {
    expect(moyskladMoment('2026-11-01 12:00:00.000')).toBe('2026-11-01T09:00:00.000Z')
    expect(moyskladMoment('bad')).toBeNull()
    expect(
      saleLine('sale', 'x', {
        quantity: 2,
        price: 10000,
        discount: 10,
        assortment: ref(P1, 'variant'),
      }),
    ).toMatchObject({ productId: P1, units: 2, revenue: 18000 })
    expect(saleLine('sale', 'x', { quantity: 0, price: 1, assortment: ref(P1) })).toBeNull()
  })

  it('builds catalog, stock, per-item sales, returns, low stock and question matches', async () => {
    const r = reader(
      {
        product: [
          {
            id: P1,
            name: 'Кофе зерновой 1 кг',
            article: 'CF-1',
            pathName: 'Кофе',
            salePrices: [{ value: 150000 }],
          },
          { id: P2, name: 'Чай зелёный', pathName: 'Чай', salePrices: [{ value: 50000 }] },
          { id: P3, name: 'Кружка', archived: true },
        ],
        stock: [
          { ...ref(P1), stock: 2, price: 90000 },
          { ...ref(P2), stock: 100, price: 20000 },
          { ...ref(P3), stock: 7, price: 10000 },
        ],
        retaildemand: [
          { id: D1, applicable: true, moment: '2026-11-10 10:00:00.000' },
          // Not posted: never a sale.
          { id: D2, applicable: false, moment: '2026-11-10 11:00:00.000' },
          // Outside the 90-day window.
          { id: D3, applicable: true, moment: '2026-01-01 10:00:00.000' },
        ],
        retailsalesreturn: [{ id: R1, applicable: true, moment: '2026-11-10 12:00:00.000' }],
      },
      {
        [D1]: [
          { id: 'l1', quantity: 30, price: 150000, assortment: ref(P1) },
          { id: 'l2', quantity: 1, price: 50000, assortment: ref(P2) },
        ],
        [D2]: [{ id: 'l3', quantity: 999, price: 1, assortment: ref(P2) }],
        [D3]: [{ id: 'l4', quantity: 999, price: 1, assortment: ref(P2) }],
        [R1]: [{ id: 'l5', quantity: 1, price: 150000, assortment: ref(P1) }],
      },
    )
    const facts = await loadProductFacts({
      reader: r,
      workspaceId: 'ws',
      connectionId: 'c',
      at: AT,
    })
    expect(facts.cards).toHaveLength(3)
    expect(facts.lines).toHaveLength(3)
    expect(facts.missing).toEqual(['variant', 'service', 'bundle', 'demand', 'salesreturn'])
    const text = productFactsText(facts, 'Сколько осталось кофе?', AT)
    expect(text).toContain(
      'Catalog cards: 3 (products 3, variants 0, services 0, bundles 0; archived 1)',
    )
    expect(text).toContain(
      '1. Кофе зерновой 1 кг (арт. CF-1): продано 30 шт. на 45 000 ₽, возвраты 1 шт.; остаток сейчас: 2',
    )
    expect(text).toContain('Running out')
    expect(text).toContain('Кофе зерновой 1 кг (арт. CF-1): остаток 2')
    expect(text).toContain('Most returned items')
    expect(text).toContain('In stock but not sold in the last 90 days')
    expect(text).toContain('Кружка: остаток 7, по себестоимости 700 ₽')
    expect(text).toContain('Catalog items matching the question (1 found')
    expect(text).toContain(
      'Not granted to the archive, so not used: variant, service, bundle, demand, salesreturn',
    )
    expect(text).not.toContain('999')
  })

  it('says stock is unavailable instead of inventing zero when the report is not granted', async () => {
    const r = reader({ product: [{ id: P1, name: 'Кофе' }] }, {})
    const text = productFactsText(
      await loadProductFacts({ reader: r, workspaceId: 'ws', connectionId: 'c2', at: AT }),
      'остатки',
      AT,
    )
    expect(text).toContain('Stock: not available')
    expect(text).not.toContain('items in stock')
  })

  it('reuses the facts for a few minutes instead of decrypting the archive per question', async () => {
    const r = reader({ product: [{ id: P1, name: 'Кофе' }] }, {})
    await loadProductFacts({ reader: r, workspaceId: 'ws', connectionId: 'c3', at: AT })
    const reads = r.reads.length
    await loadProductFacts({
      reader: r,
      workspaceId: 'ws',
      connectionId: 'c3',
      at: new Date(AT.getTime() + 60_000),
    })
    expect(r.reads.length).toBe(reads)
  })

  it('recognizes product and stock questions', () => {
    expect(productQuestion('какие товары продаются лучше всего')).toBe(true)
    expect(productQuestion('что заканчивается на складе')).toBe(true)
    expect(productQuestion('как дела у менеджера Иванова')).toBe(false)
  })
})
