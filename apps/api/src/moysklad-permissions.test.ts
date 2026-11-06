import { describe, expect, it } from 'vitest'
import { projectMoyskladReadPermissions } from './moysklad-permissions'

describe('MoySklad current actor read permissions, PII-free projection', () => {
  it('projects camelCase scoped views and never returns employee identity or write rights', () => {
    const report = projectMoyskladReadPermissions({
      id: 'person-sensitive-uuid', email: 'secret@example.com',
      fullName: 'Person', phone: '+79998887766', inn: 'sensitive',
      permissions: {
        customerOrder: { view: 'ALL', update: 'ALL', delete: 'ALL' },
        product: { view: 'OWN_GROUP', create: 'ALL' },
        counterparty: { view: 'NONE' },
        paymentOut: { view: 'OWN' },
        stock: { view: 'ALL' },
      },
    })
    const byKey = Object.fromEntries(report.map((row) => [row.collection, row.status]))
    expect(byKey).toMatchObject({
      customerorder: 'all', product: 'restricted', counterparty: 'denied',
      paymentout: 'restricted', stock: 'all', organization: 'unknown',
    })
    expect(JSON.stringify(report)).not.toMatch(/secret@example.com|Person|79998887766|inn|delete|update/)
    expect(report.every((row) => row.complete === false &&
      row.providerGetVerified === false && row.storedCount === null)).toBe(true)
  })

  it('maps official good/myCompany aliases without inventing permissions for unrelated collections', () => {
    const report = projectMoyskladReadPermissions({
      permissions: {
        good: { view: 'ALL', create: 'ALL', delete: 'ALL' },
        myCompany: { view: 'OWN_GROUP_SHARED', update: 'ALL' },
        stock: { VIEW: 'ALL' },
        invoiceOut: { view: 'UNKNOWN_VALUE' },
      },
    })
    const rights = Object.fromEntries(report.map(({ collection, status }) => [collection, status]))
    expect(rights).toMatchObject({
      product: 'all', service: 'all',
      organization: 'restricted', stock: 'all',
      invoiceout: 'unknown',
      bundle: 'unknown', assortment: 'unknown', variant: 'unknown',
    })
    expect(JSON.stringify(report)).not.toMatch(/myCompany|OWN_GROUP_SHARED|update|create|delete/)
  })

  it('treats conflicting direct/official alias permissions as UNKNOWN until a real GET', () => {
    const report = projectMoyskladReadPermissions({
      permissions: {
        product: { view: 'NONE' }, good: { view: 'ALL' },
        organization: { view: 'ALL' }, myCompany: { view: 'OWN' },
      },
    })
    expect(report.find((r) => r.collection === 'product')?.status).toBe('unknown')
    expect(report.find((r) => r.collection === 'organization')?.status).toBe('unknown')
  })

  it('rejects untrusted or incomplete context, and does not infer missing scopes', () => {
    expect(() => projectMoyskladReadPermissions({ permissions: null })).toThrow()
    expect(() => projectMoyskladReadPermissions([])).toThrow()
    expect(() => projectMoyskladReadPermissions({ permissions: [] })).toThrow()
    const missing = projectMoyskladReadPermissions({
      permissions: { product: { create: 'ALL' }, contract: 'ALL' },
    })
    expect(missing.find((row) => row.collection === 'product')?.status).toBe('unknown')
    expect(missing.find((row) => row.collection === 'contract')?.status).toBe('unknown')
    expect(missing.find((row) => row.collection === 'stock')?.status).toBe('unknown')
  })
})
