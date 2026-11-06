import { describe, expect, it } from 'vitest'
import { normalizeMoyskladArchiveRow } from './moysklad-read'

const SKU = '94975104-3cad-11e8-1e44-bd4d00000084'

describe('MoySklad fixed report row identity', () => {
  it('accepts stock assortmentId and a same-origin assortment href with a harmless query', () => {
    expect(normalizeMoyskladArchiveRow('stock', { assortmentId: SKU, stock: 7 }))
      .toMatchObject({ id: SKU, value: { id: SKU, stock: 7 } })
    expect(normalizeMoyskladArchiveRow('stock', { meta: {
      href: 'https://api.moysklad.ru/api/remap/1.2/entity/product/' + SKU + '?expand=supplier',
    }, reserve: 1 })).toMatchObject({ id: SKU, value: { id: SKU, reserve: 1 } })
  })
  it('refuses off-origin or invalid links and unknown report keys', () => {
    for (const input of [
      {}, null, [], { stock: 7 }, { assortmentId: 'test' },
      { meta: { href: 'https://attacker.invalid/entity/product/' + SKU } },
      { meta: { href: 'http://api.moysklad.ru/api/remap/1.2/entity/product/' + SKU } },
      { meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/employee/' + SKU } },
      { meta: { href: 'https://api.moysklad.ru/api/remap/1.2/entity/product/../../secrets' } },
    ]) expect(normalizeMoyskladArchiveRow('stock', input)).toBeNull()
  })
  it('preserves normal entity payload but rejects missing provider ids', () => {
    const value = { id: 'local-object-id', name: 'catalogued' }
    expect(normalizeMoyskladArchiveRow('product', value)).toEqual({
      id: 'local-object-id', value,
    })
    expect(normalizeMoyskladArchiveRow('product', { name: 'no-id' })).toBeNull()
  })
})
