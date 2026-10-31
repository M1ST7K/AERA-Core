import { extractRecord } from '@aera/connector-rest'
import { describe, expect, it } from 'vitest'
import { compilePreset } from './compile'
import { presetById } from './index'

describe('Bitrix24 Kosmos-era CRM user fields', () => {
  it('keeps unknown scalar, array and file-like UF_CRM values out of the canonical payload', () => {
    const compiled = compilePreset(presetById('bitrix24')!, {
      portal: 'acme.bitrix24.ru',
      webhook: '1/test-secret',
    })
    const resource = compiled.config.resources.find((item) => item.key === 'deals')!
    const extracted = extractRecord(
      {
        ID: '42',
        STAGE_ID: 'C3:NEW',
        OPPORTUNITY: '1250.50',
        CURRENCY_ID: 'RUB',
        DATE_CREATE: '2026-10-31T10:00:00+03:00',
        DATE_MODIFY: '2026-10-31T11:00:00+03:00',
        // New/custom CRM card fields can have provider-specific shapes. They are deliberately not
        // coerced into AERA canonical fields until an explicit mapping exists.
        UF_CRM_AVATAR: '991',
        UF_CRM_FILE: ['1201', '1202'],
        UF_CRM_IBLOCK_SECTION: [19, 33],
        UF_CRM_LINK: 'https://example.test/card/42',
      },
      resource,
      compiled.fieldMaps['deals'],
    )

    expect(extracted.id).toBe('42')
    expect(extracted.payload['status']).toBe('C3:NEW')
    expect(extracted.payload['amount_minor']).toBe(125050)
    expect(extracted.payload['currency']).toBe('RUB')
    expect(extracted.payload['invalid']).toBeUndefined()
    expect(Object.keys(extracted.payload).some((key) => key.startsWith('UF_CRM_'))).toBe(false)
  })
})

describe('RetailCRM 2026 API v5 compatibility', () => {
  it('uses the documented apiKey request parameter and keeps current read endpoints', () => {
    const compiled = compilePreset(presetById('retailcrm')!, {
      account: 'acme.retailcrm.ru',
      apiKey: 'retail-secret',
      currency: 'RUB',
      timezone: '+03:00',
    })

    expect(compiled.config.baseUrl).toBe('https://acme.retailcrm.ru/api/v5')
    expect(compiled.config.auth).toEqual({ kind: 'query_param', paramName: 'apiKey' })
    expect(compiled.config.resources.map((resource) => [resource.key, resource.path])).toEqual([
      ['orders', '/orders'],
      ['customers', '/customers'],
    ])
    expect(JSON.stringify(compiled.config)).not.toContain('retail-secret')
    expect(compiled.secrets['apiKey']).toBe('retail-secret')
  })
})
