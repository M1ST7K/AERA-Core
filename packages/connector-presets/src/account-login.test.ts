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
describe('MoySklad connects by API token', () => {
  it('offers the API token as the way to connect, not a login/password sign-in', () => {
    expect(planConnection(providerManifest(preset), { delegatedConfigured: false })).toMatchObject({
      action: 'api_key',
      method: 'api_key',
    })
    expect(providerManifest(preset).supportedAuth).not.toContain('account_login')
    expect(publicPreset(preset, 'ru').accountLogin).toBeUndefined()
    expect(publicPreset(preset, 'ru').fields.map((f) => f.key)).toEqual(['token', 'currency'])
  })
  it('compiles a Bearer token source on the fixed endpoint with the token only in secrets', () => {
    const compiled = compilePreset(preset, { token: 'test-only-token', currency: 'RUB' })
    expect(compiled.config.auth.kind).toBe('bearer')
    expect(compiled.config.baseUrl).toBe('https://api.moysklad.ru/api/remap/1.2')
    expect(JSON.stringify(compiled.config)).not.toContain('test-only-token')
  })
  it('refuses the login/password form for MoySklad and any provider without one', () => {
    expect(() => accountLoginPreset(preset)).toThrow('Invalid preset values')
    expect(() => accountLoginPreset(presetById('hubspot')!)).toThrow('Invalid preset values')
  })
})
