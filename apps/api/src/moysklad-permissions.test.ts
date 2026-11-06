import { describe, expect, it } from 'vitest'
import { projectMoyskladReadPermissions } from './moysklad-permissions'

describe('MoySklad current actor read permissions, PII-free projection', () => {
  it('projects camelCase scoped views and never returns employee identity or write rights', () => {
    const report = projectMoyskladReadPermissions({
      id: 'person-sensitive-uuid', email: 'secret@example.com',
      fullName: 'Person', phone: '+79998887766', inn: 'sensitive',
      permissions: {
        customerOrder: { view: 'ALL', update: 'ALL', delete: 'ALL' },
        product: { view: 'GROUP', create: 'ALL' },
        counterparty: { view: 'NONE' },
        paymentOut: { view: 'AUTHOR' },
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
