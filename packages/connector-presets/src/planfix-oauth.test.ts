import { describe, expect, it } from 'vitest'
import { compileOAuthPresetWithContext, presetById, type ApiPreset } from './index'
import {
  PLANFIX_OAUTH_APPLICATION,
  planfixRestAccountHost,
  verifyPlanfixOAuthCallback,
} from './planfix-oauth'

describe('Planfix: trusted OAuth account identity and least privilege', () => {
  it('uses global authorization, fixed token endpoint and mandatory PKCE', () => {
    expect(PLANFIX_OAUTH_APPLICATION.provider).toMatchObject({
      authorizeUrl: 'https://auth.planfix.com/oauth/authorize',
      tokenUrl: 'https://auth.planfix.com/oauth/token',
      tokenRequest: 'form',
      clientAuth: 'basic',
      pkce: true,
      scope: 'openid task_readonly contact_readonly',
    })
    expect(PLANFIX_OAUTH_APPLICATION.provider.scope).not.toMatch(/(?:_add|_update|_delete)/)
  })

  it.each([
    ['https://aera.planfix.nl', 'aera.planfix.nl'],
    ['https://example.planfix.com/', 'example.planfix.com'],
    ['https://demo.planfix.ru', 'demo.planfix.ru'],
    ['https://example.planfix.ua', 'example.planfix.ua'],
    ['aera.planfix.nl', 'aera.planfix.nl'],
    ['demo', 'demo.planfix.ru'],
  ])('accepts an exact Planfix REST account origin %s', (input, expected) => {
    expect(planfixRestAccountHost(input)).toBe(expected)
  })

  it.each([
    'https://aera.planfix.nl.evil.test',
    'https://planfix.nl.evil.test',
    'http://aera.planfix.nl',
    'https://aera.planfix.nl:444/',
    'https://evil.test@aera.planfix.nl',
    'https://aera.planfix.nl/rest',
    'https://aera.planfix.nl?next=evil',
    'https://aera.planfix.nl#unsafe',
    'https://127.0.0.1',
    'https://aera.planfix.nl@127.0.0.1',
    '//aera.planfix.nl',
  ])('rejects untrusted account URL %s before a request', (input) => {
    expect(() => planfixRestAccountHost(input)).toThrow(
      expect.objectContaining({ name: 'PresetError' }),
    )
  })

  it('verifies the exact global issuer from the provider callback', () => {
    expect(verifyPlanfixOAuthCallback({ params: { iss: 'https://auth.planfix.com' } })).toBe(true)
    expect(verifyPlanfixOAuthCallback({ params: { iss: 'https://auth.planfix.ru' } })).toBe(false)
    expect(verifyPlanfixOAuthCallback({ params: {} })).toBe(false)
  })

  it('compiles OAuth consent from trusted token account_url without user-supplied account', () => {
    const preset = presetById('planfix') as ApiPreset
    expect(preset.oauth?.tokenResponse?.values).toEqual({ account: 'account_url' })
    expect(preset.oauth?.authorize?.requireGrantedScopes).toBe(true)
    const compiled = compileOAuthPresetWithContext(
      preset,
      {},
      {
        account: 'https://aera.planfix.nl',
      },
    )
    expect(compiled.config.baseUrl).toBe('https://aera.planfix.nl/rest')
    expect(compiled.config.auth).toMatchObject({ kind: 'oauth2', client: 'planfix' })
    expect(compiled.config.resources.map((resource) => resource.key)).toEqual(['tasks', 'contacts'])
  })

  it('does not connect when the token response returns an arbitrary account host', () => {
    const preset = presetById('planfix') as ApiPreset
    expect(() =>
      compileOAuthPresetWithContext(
        preset,
        {},
        {
          account: 'https://localhost',
        },
      ),
    ).toThrow(expect.objectContaining({ name: 'PresetError' }))
  })
})
