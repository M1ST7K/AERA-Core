import { describe, expect, it } from 'vitest'
import { compileOAuthPresetWithContext } from './oauth-context'
import { presetById } from './index'
import type { ApiPreset } from './types'

const preset: ApiPreset = {
  id: 'dynamic-oauth-test',
  name: 'Dynamic OAuth Test',
  category: 'crm',
  region: 'global',
  method: 'api',
  docsUrl: 'https://example.com/docs',
  reads: { ru: 'Тест.', en: 'Test.' },
  fields: [],
  oauth: { client: 'dynamic-oauth-test' },
  build: (values) => ({
    baseUrl: values['apiBaseUrl'] ?? '',
    auth: { kind: 'bearer' },
    resources: [
      {
        key: 'deals',
        entityType: 'opportunity',
        path: '/deals',
        pagination: { kind: 'none' },
        pageSize: 100,
        idPath: 'id',
        updatedAtPath: 'updated_at',
      },
    ],
    fieldMaps: { deals: { status: { path: 'status' } } },
  }),
}

describe('OAuth preset server context', () => {
  it('feeds a token-response value into the ordinary validated preset build', () => {
    const compiled = compileOAuthPresetWithContext(
      preset,
      {},
      {
        apiBaseUrl: 'https://tenant.example.com/api',
      },
    )
    expect(compiled.config.baseUrl).toBe('https://tenant.example.com/api')
    expect(compiled.config.auth).toEqual({ kind: 'oauth2', client: 'dynamic-oauth-test' })
  })

  it('uses the validated Pipedrive account only after OAuth consent', () => {
    const preset = presetById('pipedrive')
    expect(preset?.method).toBe('api')
    if (!preset || preset.method !== 'api') return
    const compiled = compileOAuthPresetWithContext(preset, {}, { company: 'acme' })
    expect(compiled.config.baseUrl).toBe('https://acme.pipedrive.com/api/v2')
    expect(compiled.config.auth).toEqual({ kind: 'oauth2', client: 'pipedrive' })
  })

})
