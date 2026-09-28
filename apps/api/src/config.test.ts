import { describe, expect, it } from 'vitest'
import { ConfigError, loadApiConfig } from './config'

const KEY = Buffer.alloc(32, 1).toString('base64')
const PRODUCTION = {
  AERA_ENV: 'production',
  AERA_BUILD_SHA: 'abcdef1234567',
  DATABASE_URL: 'postgres://db/aera',
  AERA_CREDENTIALS_KEY: KEY,
  AERA_AUTH_PROVIDER: 'password',
  AERA_AUTH_REGISTRATION: 'open',
  AERA_API_CORS_ORIGINS: 'https://app.example',
} as const

describe('api configuration', () => {
  it('keeps telemetry export disabled unless a strong server-side token is configured', () => {
    expect(() => loadApiConfig({ AERA_TELEMETRY_TOKEN: 'short' })).toThrow(/TELEMETRY_TOKEN/)
    const token = 't'.repeat(32)
    const local = loadApiConfig({ AERA_TELEMETRY_TOKEN: token })
    expect(local.telemetryToken).toBe(token)
  })

  it('requires HubSpot client id and secret as one server-side pair', () => {
    expect(() => loadApiConfig({ AERA_HUBSPOT_CLIENT_ID: 'client' })).toThrow(ConfigError)
    expect(() => loadApiConfig({ AERA_HUBSPOT_CLIENT_SECRET: 'secret' })).toThrow(ConfigError)

    const local = loadApiConfig({
      AERA_HUBSPOT_CLIENT_ID: 'client',
      AERA_HUBSPOT_CLIENT_SECRET: 'secret',
      AERA_HUBSPOT_REDIRECT_URI: 'http://localhost:8787/v1/integrations/oauth/hubspot/callback',
    })
    expect(local.mode).toBe('local')
    if (local.mode === 'local') {
      expect(local.hubSpotOAuth).toEqual({ clientId: 'client', clientSecret: 'secret' })
      expect(local.oauthRedirectUris.hubspot).toBe(
        'http://localhost:8787/v1/integrations/oauth/hubspot/callback',
      )
    }
  })

  it('requires Yandex Direct OAuth credentials and redirect as one server-side configuration', () => {
    expect(() => loadApiConfig({ AERA_YANDEX_DIRECT_CLIENT_ID: 'client' })).toThrow(ConfigError)
    expect(() => loadApiConfig({ AERA_YANDEX_DIRECT_CLIENT_SECRET: 'secret' })).toThrow(ConfigError)

    const local = loadApiConfig({
      AERA_YANDEX_DIRECT_CLIENT_ID: 'client',
      AERA_YANDEX_DIRECT_CLIENT_SECRET: 'secret',
      AERA_YANDEX_DIRECT_REDIRECT_URI:
        'http://localhost:8787/v1/integrations/oauth/yandex_direct/callback',
    })
    expect(local.mode).toBe('local')
    if (local.mode === 'local') {
      expect(local.yandexDirectOAuth).toEqual({ clientId: 'client', clientSecret: 'secret' })
      expect(local.oauthRedirectUris.yandex_direct).toBe(
        'http://localhost:8787/v1/integrations/oauth/yandex_direct/callback',
      )
    }

    expect(() =>
      loadApiConfig({
        ...PRODUCTION,
        AERA_YANDEX_DIRECT_CLIENT_ID: 'client',
        AERA_YANDEX_DIRECT_CLIENT_SECRET: 'secret',
        AERA_YANDEX_DIRECT_REDIRECT_URI:
          'http://api.example/v1/integrations/oauth/yandex_direct/callback',
      }),
    ).toThrow(/https/)
  })

  it('passes the HubSpot app secret only through production server configuration', () => {
    const config = loadApiConfig({
      ...PRODUCTION,
      AERA_HUBSPOT_CLIENT_ID: 'client',
      AERA_HUBSPOT_CLIENT_SECRET: 'secret',
      AERA_HUBSPOT_REDIRECT_URI: 'https://api.example/v1/integrations/oauth/hubspot/callback',
    })
    expect(config.mode).toBe('production')
    if (config.mode === 'production')
      expect(config.production.hubSpotOAuth).toEqual({
        clientId: 'client',
        clientSecret: 'secret',
      })
    expect(JSON.stringify(config)).not.toContain('accessToken')
    expect(JSON.stringify(config)).not.toContain('refreshToken')
    expect(() =>
      loadApiConfig({
        ...PRODUCTION,
        AERA_HUBSPOT_CLIENT_ID: 'client',
        AERA_HUBSPOT_CLIENT_SECRET: 'secret',
        AERA_HUBSPOT_REDIRECT_URI: 'http://api.example/v1/integrations/oauth/hubspot/callback',
      }),
    ).toThrow(/https/)
  })
})
