import { describe, expect, it } from 'vitest'
import {
  compileOAuthPreset,
  publicPreset,
  isOAuthOnly,
  presetById,
  providerManifest,
  planConnection,
  type ApiPreset,
} from './index'
import {
  intercomApiOrigin,
  intercomOAuthAccount,
  INTERCOM_OAUTH_APPLICATION,
} from './intercom-oauth'

describe('Intercom region-safe, access-only OAuth contract', () => {
  const preset = presetById('intercom') as ApiPreset

  it.each([
    ['us', 'https://app.intercom.com/oauth', 'https://api.intercom.io'],
    ['eu', 'https://app.eu.intercom.com/oauth', 'https://api.eu.intercom.io'],
    ['au', 'https://app.au.intercom.com/oauth', 'https://api.au.intercom.io'],
  ])('chooses fixed Intercom hosts for %s', (region, auth, api) => {
    expect(intercomOAuthAccount({ region })).toEqual({
      values: { region },
      authorizeUrl: auth,
      tokenUrl: 'https://api.intercom.io/auth/eagle/token',
    })
    expect(intercomApiOrigin(region)).toBe(api)
    expect(compileOAuthPreset(preset, { region }).config).toMatchObject({
      baseUrl: api,
      auth: { kind: 'oauth2', client: 'intercom' },
    })
  })

  it.each(['https://evil.test', 'us.evil.test', '', 'US', '../eu', 'eu/', 'au?next=evil'])(
    'rejects untrusted region %s',
    (region) => {
      expect(intercomOAuthAccount({ region })).toBeNull()
      expect(() => intercomApiOrigin(region)).toThrow()
    },
  )

  it('preserves legacy manual token while requiring tenant-aware OAuth', () => {
    expect(compileOAuthPreset(preset, {}).config.baseUrl).toBe('https://api.intercom.io')
    expect(preset.account).toEqual(['region'])
    expect(isOAuthOnly(preset)).toBe(true)
    const published = publicPreset(preset, 'en')
    expect(published.oauthOnly).toBe(true)
    expect(published.fields.map((f) => f.key)).toEqual(['region'])
    expect(JSON.stringify(published)).not.toContain('Access token')
    expect(preset.fields.find((field) => field.key === 'token')?.secret).toBe('token')
    expect(preset.oauth).toEqual({
      client: 'intercom',
      tokenRequest: { grantTypeParam: false, redirectUriParam: false },
      tokenResponse: { refreshTokenPath: false, expiresInPath: false },
    })
    expect(INTERCOM_OAUTH_APPLICATION.provider).toMatchObject({
      tokenRequest: 'form',
      clientAuth: 'body',
      needsPortal: false,
    })
    expect(INTERCOM_OAUTH_APPLICATION.provider).not.toHaveProperty('scope')
    const manifest = providerManifest(preset)
    expect(manifest).toMatchObject({
      supportedAuth: ['oauth'],
      registration: 'APP_DRAFT_CREATED',
      writeAccess: false,
    })
    // A public customer must never be redirected to paste a private Intercom access token.
    expect(planConnection(manifest, { delegatedConfigured: true })).toMatchObject({
      action: 'request',
      delegatedUnavailable: 'APP_NOT_APPROVED',
    })
  })
})
