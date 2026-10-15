import { describe, expect, it } from 'vitest'
import { loadApiConfig, type Env } from './config'

const BASE: Env = {
  AERA_ENV: 'production',
  AERA_BUILD_SHA: '0123456789abcdef',
  DATABASE_URL: 'postgres://aera:secret@db/aera',
  AERA_CREDENTIALS_KEY: Buffer.alloc(32, 7).toString('base64'),
  AERA_AUTH_PROVIDER: 'password',
  AERA_AUTH_REGISTRATION: 'open',
  AERA_API_CORS_ORIGINS: 'https://aera-platform.ru',
}

const SHARED_EMAIL = {
  AERA_EMAIL_FROM: 'AERA <info@aera-platform.ru>',
  AERA_EMAIL_VERIFY_URL: 'https://aera-platform.ru/verify-email',
}

describe('production verification email config', () => {
  it('opens registration with a complete implicit-TLS SMTP configuration', () => {
    const config = loadApiConfig({
      ...BASE,
      ...SHARED_EMAIL,
      AERA_EMAIL_PROVIDER: 'smtp',
      AERA_SMTP_HOST: 'smtp.timeweb.ru',
      AERA_SMTP_PORT: '465',
      AERA_SMTP_USERNAME: 'info@aera-platform.ru',
      AERA_SMTP_PASSWORD: 'secret password',
    })

    expect(config.mode).toBe('production')
    if (config.mode !== 'production') throw new Error('expected production config')
    expect(config.production.auth.registrationOpen).toBe(true)
    expect(config.production.email).toEqual({
      provider: 'smtp',
      host: 'smtp.timeweb.ru',
      port: 465,
      username: 'info@aera-platform.ru',
      password: 'secret password',
      from: 'AERA <info@aera-platform.ru>',
      verifyUrl: 'https://aera-platform.ru/verify-email',
    })
  })

  it('fails closed when an SMTP password is missing', () => {
    expect(() =>
      loadApiConfig({
        ...BASE,
        ...SHARED_EMAIL,
        AERA_EMAIL_PROVIDER: 'smtp',
        AERA_SMTP_HOST: 'smtp.timeweb.ru',
        AERA_SMTP_PORT: '465',
        AERA_SMTP_USERNAME: 'info@aera-platform.ru',
      }),
    ).toThrow('AERA_SMTP_PASSWORD is required in production')
  })

  it('rejects malformed SMTP ports', () => {
    expect(() =>
      loadApiConfig({
        ...BASE,
        ...SHARED_EMAIL,
        AERA_EMAIL_PROVIDER: 'smtp',
        AERA_SMTP_HOST: 'smtp.timeweb.ru',
        AERA_SMTP_PORT: 'not-a-port',
        AERA_SMTP_USERNAME: 'info@aera-platform.ru',
        AERA_SMTP_PASSWORD: 'secret password',
      }),
    ).toThrow('AERA_SMTP_PORT must be a TCP port')
  })

  it('keeps the existing Resend provider working', () => {
    const config = loadApiConfig({
      ...BASE,
      ...SHARED_EMAIL,
      AERA_EMAIL_PROVIDER: 'resend',
      AERA_RESEND_API_KEY: 're_test',
    })

    expect(config.mode).toBe('production')
    if (config.mode !== 'production') throw new Error('expected production config')
    expect(config.production.auth.registrationOpen).toBe(true)
    expect(config.production.email).toEqual({
      provider: 'resend',
      apiKey: 're_test',
      from: 'AERA <info@aera-platform.ru>',
      verifyUrl: 'https://aera-platform.ru/verify-email',
    })
  })
})

const GOOGLE_ANALYTICS_OAUTH: Env = {
  AERA_OAUTH_STATE_SECRET: 's'.repeat(32),
  GOOGLE_ANALYTICS_CLIENT_ID: 'ga-client',
  GOOGLE_ANALYTICS_CLIENT_SECRET: 'ga-secret',
}

describe('production Google Analytics OAuth config', () => {
  it('accepts the server-owned callback path', () => {
    const config = loadApiConfig({
      ...BASE,
      ...GOOGLE_ANALYTICS_OAUTH,
      GOOGLE_ANALYTICS_REDIRECT_URI:
        'https://api.aera-platform.ru/v1/oauth/callback/google-analytics',
    })

    expect(config.oauth?.clients['google-analytics']?.redirectUri).toBe(
      'https://api.aera-platform.ru/v1/oauth/callback/google-analytics',
    )
  })

  it('rejects a mismatched callback path or query before startup', () => {
    const wrong = (redirectUri: string) =>
      loadApiConfig({
        ...BASE,
        ...GOOGLE_ANALYTICS_OAUTH,
        GOOGLE_ANALYTICS_REDIRECT_URI: redirectUri,
      })

    expect(() => wrong('https://api.aera-platform.ru/oauth/callback/google-analytics')).toThrow(
      'GOOGLE_ANALYTICS_REDIRECT_URI must use /v1/oauth/callback/google-analytics without query',
    )
    expect(() =>
      wrong('https://api.aera-platform.ru/v1/oauth/callback/google-analytics?source=desktop'),
    ).toThrow(
      'GOOGLE_ANALYTICS_REDIRECT_URI must use /v1/oauth/callback/google-analytics without query',
    )
  })
})
