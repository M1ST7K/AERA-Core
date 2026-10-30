import { describe, expect, it } from 'vitest'
import { compilePreset } from './compile'
import { PRESETS } from './index'

describe('Bitrix24 call follow-up privacy mapping', () => {
  it('maps contact and lead phones to semantic phone_hash xrefs', () => {
    const preset = PRESETS.find((item) => item.id === 'bitrix24')
    expect(preset).toBeDefined()
    if (!preset) return
    const compiled = compilePreset(preset, {
      portal: 'demo.bitrix24.ru',
      webhook: '1/abc123',
    })
    for (const key of ['contacts', 'leads']) {
      expect(compiled.fieldMaps[key]?.crossReferences).toContainEqual({
        field: 'phone_hash',
        path: 'PHONE[0].VALUE',
      })
    }
  })
})
