import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// XSD and app publication are separate external acceptance gates. These tests
// prevent accidental descriptor drift within the Core/Website integration.
const xml = readFileSync(
  new URL('../../../docs/integrations/moysklad-vendor-descriptor.xml', import.meta.url),
  'utf8',
)

describe('Official MoySklad Vendor v2 descriptor (developer draft)', () => {
  it('binds the fixed provider-composed installation URI and official host iframe', () => {
    expect(xml).toContain('xmlns="https://apps-api.moysklad.ru/xml/ns/appstore/app/v2"')
    expect(xml).toContain('https://apps-api.moysklad.ru/xml/ns/appstore/app/v2/application-v2.xsd')
    expect(xml).toMatch(/<endpointBase>https:\/\/api\.aera-platform\.ru\/v1<\/endpointBase>/)
    expect(xml).toContain(
      '<iframe type="main" sourceUrl="https://aera-platform.ru/moysklad-vendor/iframe" useContextKey="false">',
    )
    expect(xml).toContain('<user-context/>')
    expect(xml).not.toContain('/v1/vendor/moysklad')
    expect(xml).not.toContain('example.com')
  })

  it('allows only the read-only entity groups required by AERA source preset', () => {
    const access = xml.match(/<access>([\s\S]*?)<\/access>/)?.[1] ?? ''
    expect(access).toContain('<scope>custom</scope>')
    expect(access).not.toMatch(/<scope>admin<\/scope>/)
    const requiredGroups = [
      'customerOrder', 'paymentIn', 'retailDemand',
      'retailSalesReturn', 'company', 'good', 'warehouse',
    ]
    for (const group of requiredGroups)
      expect(access).toContain(`<${group}><view/></${group}>`)
    for (const forbidden of ['create', 'update', 'delete', 'approve', 'print',
      'useOwnWebhooks', 'useAllWebhooks', 'admin'])
      expect(access).not.toContain(`<${forbidden}`)
    expect((access.match(/<view\/>/g) ?? [])).toHaveLength(requiredGroups.length)
  })
})
