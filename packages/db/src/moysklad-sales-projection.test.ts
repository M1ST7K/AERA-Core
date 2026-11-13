import { describe, expect, it } from 'vitest'
import {
  retailDocumentFact,
  retailPositionFact,
  summarizeRetailPreview,
} from './moysklad-sales-projection'

const DOC = '11111111-2222-4333-8444-555555555555'
const SKU = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const SKU2 = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
const POS1 = '22222222-3333-4444-8555-666666666666'
const POS2 = '33333333-4444-4555-8666-777777777777'
const POS3 = '44444444-5555-4666-8777-888888888888'
const POS4 = '55555555-6666-4777-8888-999999999999'
const href = (id: string) => `https://api.moysklad.ru/api/remap/1.2/entity/product/${id}`

describe('private MoySklad retail projection (non-authoritative sample)', () => {
  it('accepts only explicitly posted retail documents with matching UUIDs', () => {
    expect(retailDocumentFact('retaildemand', DOC, { id: DOC, applicable: true })).toEqual({
      id: DOC,
      kind: 'retaildemand',
    })
    expect(retailDocumentFact('retaildemand', DOC, { id: DOC })).toBeNull()
    expect(retailDocumentFact('retaildemand', DOC, { id: DOC, applicable: false })).toBeNull()
    expect(retailDocumentFact('retaildemand', DOC, { id: 'wrong', applicable: true })).toBeNull()
    expect(
      retailDocumentFact('retaildemand', 'attacker', {
        id: 'attacker',
        applicable: true,
      }),
    ).toBeNull()
  })

  it('extracts product UUID and decimal units, dropping all customer and pricing fields', () => {
    const document = retailDocumentFact('retaildemand', DOC, {
      id: DOC,
      applicable: true,
      customer: 'PERSONAL INFO',
    })!
    const value = {
      id: POS1,
      quantity: 1.5,
      assortment: { meta: { href: href(SKU) } },
      counterparty: { name: 'PERSONAL INFO' },
      price: 12345,
      email: 'private@example.com',
    }
    expect(retailPositionFact(document, value)).toEqual({
      documentId: DOC,
      kind: 'retaildemand',
      positionId: POS1,
      productId: SKU,
      units: 1.5,
    })
    expect(JSON.stringify(retailPositionFact(document, value))).not.toMatch(
      /PERSONAL INFO|price|email|example.com/,
    )
  })

  it('rejects arbitrary domains, credentials, fragments, invalid quantities and types', () => {
    const doc = { id: DOC, kind: 'retaildemand' as const }
    const record = (link: string, quantity: unknown) => ({
      id: POS1,
      quantity,
      assortment: { meta: { href: link } },
    })
    expect(retailPositionFact(doc, record('https://evil.test/entity/product/' + SKU, 1))).toBeNull()
    expect(
      retailPositionFact(
        doc,
        record('https://user:pass@api.moysklad.ru/api/remap/1.2/entity/product/' + SKU, 1),
      ),
    ).toBeNull()
    expect(retailPositionFact(doc, record(href(SKU) + '#token', 1))).toBeNull()
    expect(retailPositionFact(doc, record(href(SKU) + '?raw=1', 1))).toBeNull()
    expect(retailPositionFact(doc, record(href(SKU), -4))).toBeNull()
    expect(retailPositionFact(doc, record(href(SKU), Infinity))).toBeNull()
    expect(retailPositionFact(doc, record(href(SKU), 1.005))?.units).toBe(1.005)
    expect(retailPositionFact(doc, record(href(SKU), 0.1 + 0.2))?.units).toBe(0.3)
    expect(retailPositionFact(doc, record(href(SKU), 1.0000001))).toBeNull()
    expect(retailPositionFact(doc, record(href(SKU), 1.23456))).toBeNull()
    expect(retailPositionFact(doc, record(href(SKU), '2'))).toBeNull()
    expect(retailPositionFact(doc, { ...record(href(SKU), 1), id: 'not-uuid' })).toBeNull()
  })

  it('summarizes retail sales minus returns, never orders, as incomplete preview', () => {
    const sale = { id: DOC, kind: 'retaildemand' as const }
    const returned = { id: DOC, kind: 'retailsalesreturn' as const }
    const result = summarizeRetailPreview({
      documents: [sale, returned],
      positions: [
        { documentId: DOC, kind: 'retaildemand', positionId: POS1, productId: SKU, units: 5 },
        { documentId: DOC, kind: 'retaildemand', positionId: POS1, productId: SKU, units: 5 },
        { documentId: DOC, kind: 'retailsalesreturn', positionId: POS2, productId: SKU, units: 2 },
        { documentId: DOC, kind: 'retaildemand', positionId: POS3, productId: SKU2, units: 1 },
        {
          documentId: '00000000-0000-4000-8000-000000000000',
          kind: 'retaildemand',
          positionId: POS4,
          productId: SKU2,
          units: 10000,
        },
      ],
      rejectedPositions: 1,
      truncated: true,
    })
    expect(result.items).toEqual([
      { productId: SKU, observedSoldUnits: 5, observedReturnedUnits: 2, observedNetUnits: 3 },
      { productId: SKU2, observedSoldUnits: 1, observedReturnedUnits: 0, observedNetUnits: 1 },
    ])
    expect(result).toMatchObject({
      state: 'partial',
      complete: false,
      periodVerified: false,
      returnsVerified: false,
      salesDocuments: 1,
      returnDocuments: 1,
      positionsRead: 3,
      rejectedPositions: 2,
      truncated: true,
    })
    expect(result).not.toHaveProperty('customerName')
    expect(result).not.toHaveProperty('topSellerConfirmed')
  })

  it('does not present an empty imported slice as zero sales', () => {
    expect(
      summarizeRetailPreview({
        documents: [],
        positions: [],
        rejectedPositions: 0,
        truncated: false,
      }),
    ).toMatchObject({ state: 'unavailable', items: [], complete: false })
  })
})
