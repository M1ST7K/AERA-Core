import { describe, expect, it } from 'vitest'
import {
  accountLoginPreset,
  compilePreset,
  planConnection,
  presetById,
  providerManifest,
  publicPreset,
} from './index'

const preset = presetById('moysklad')!
describe('official account login', () => {
  it('prefers account login without requiring an OAuth app and retains existing token access', () => {
    expect(planConnection(providerManifest(preset), { delegatedConfigured: false })).toMatchObject({
      action: 'login',
      method: 'account_login',
      alternatives: [{ action: 'api_key', method: 'api_key' }],
    })
    expect(compilePreset(preset, { token: 'legacy-token' }).config.auth.kind).toBe('bearer')
  })
  it('uses the same mappings and fixed endpoint with vault-only credentials and exact password bytes', () => {
    const original = compilePreset(preset, { token: 'legacy-token' })
    const login = compilePreset(accountLoginPreset(preset), {
      login: 'employee@company',
      password: ' pass with spaces ',
    })
    expect(login.config.auth.kind).toBe('basic')
    expect(login.config.baseUrl).toBe(original.config.baseUrl)
    expect(login.config.resources).toEqual(original.config.resources)
    expect(login.fieldMaps).toEqual(original.fieldMaps)
    expect(login.secrets).toEqual({ username: 'employee@company', password: ' pass with spaces ' })
    expect(JSON.stringify(login.config)).not.toContain('employee@company')
    expect(JSON.stringify(login.config)).not.toContain('pass with spaces')
  })
  it('exposes only sign-in field metadata, and refuses unsupported login providers', () => {
    const meta = publicPreset(preset, 'ru').accountLogin!
    expect(meta.fields.map((f) => f.key)).toEqual(['login', 'password', 'currency'])
    expect(meta.fields.find((f) => f.key === 'password')?.secret).toBe(true)
    expect(meta.fields.find((f) => f.key === 'login')?.secret).toBe(false)
    expect(() => accountLoginPreset(presetById('hubspot')!)).toThrow('Invalid preset values')
    expect(() =>
      compilePreset(accountLoginPreset(preset), { login: 'a:b', password: 'valid' }),
    ).toThrow()
    expect(() =>
      compilePreset(accountLoginPreset(preset), { login: 'employee@company', password: '' }),
    ).toThrow()
  })
})
