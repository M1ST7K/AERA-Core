import { describe, expect, it } from 'vitest'
import { ConfigError, loadApiConfig } from './config'

const LEGAL_ENV = {
  AERA_REGISTRATION_TERMS_VERSION: 'terms-1.0',
  AERA_REGISTRATION_PRIVACY_POLICY_VERSION: 'privacy-1.0',
} as const

function productionEnv(extra: Record<string, string | undefined> = {}) {
  return {
    AERA_ENV: 'production',
    AERA_BUILD_SHA: 'abcdef0',
    DATABASE_URL: 'postgres://local/aera',
    AERA_CREDENTIALS_KEY: Buffer.alloc(32).toString('base64'),
    AERA_AUTH_PROVIDER: 'password',
    AERA_AUTH_REGISTRATION: 'open',
    AERA_API_CORS_ORIGINS: 'https://app.example.test',
    ...extra,
  }
}

describe('production verification transports', () => {
  it('opens registration when Telegram Gateway and trusted legal versions are configured', () => {
    const config = loadApiConfig(
      productionEnv({ TELEGRAM_GATEWAY_ACCESS_TOKEN: 'gateway-access-token', ...LEGAL_ENV }),
    )

    expect(config.mode).toBe('production')
    if (config.mode !== 'production') throw new Error('expected production config')
    expect(config.production.auth.registrationOpen).toBe(true)
    expect(config.production.email).toBeUndefined()
    expect(config.production.registrationLegalVersions).toEqual({
      termsVersion: 'terms-1.0',
      privacyPolicyVersion: 'privacy-1.0',
    })
    expect(config.phoneGateway).toEqual({ accessToken: 'gateway-access-token' })
  })

  it('fails closed when phone registration is open without trusted legal versions', () => {
    expect(() =>
      loadApiConfig(productionEnv({ TELEGRAM_GATEWAY_ACCESS_TOKEN: 'gateway-access-token' })),
    ).toThrow(/AERA_REGISTRATION_TERMS_VERSION/)
  })

  it('rejects partially configured registration legal versions', () => {
    expect(() =>
      loadApiConfig(
        productionEnv({
          TELEGRAM_GATEWAY_ACCESS_TOKEN: 'gateway-access-token',
          AERA_REGISTRATION_TERMS_VERSION: 'terms-1.0',
        }),
      ),
    ).toThrow(ConfigError)
  })

  it('keeps registration closed when no verification transport is configured', () => {
    const config = loadApiConfig(productionEnv())

    expect(config.mode).toBe('production')
    if (config.mode !== 'production') throw new Error('expected production config')
    expect(config.production.auth.registrationOpen).toBe(false)
    expect(config.phoneGateway).toBeUndefined()
  })

  it('fails closed when a Gateway sender is configured without an access token', () => {
    expect(() =>
      loadApiConfig(productionEnv({ TELEGRAM_GATEWAY_SENDER_USERNAME: '@aera' })),
    ).toThrow(ConfigError)
  })

  it('fails closed when the Gateway access token has an invalid format', () => {
    expect(() =>
      loadApiConfig(productionEnv({ TELEGRAM_GATEWAY_ACCESS_TOKEN: 'bad token with spaces' })),
    ).toThrow(ConfigError)
  })
})
