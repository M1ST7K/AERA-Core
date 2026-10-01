import { describe, expect, it } from 'vitest'
import { loadWorkerConfig } from './config'

const KEY = Buffer.alloc(32, 1).toString('base64')

describe('worker configuration', () => {
  it('fails closed in production without a database or a real key', () => {
    const complete = {
      AERA_ENV: 'production',
      AERA_BUILD_SHA: 'abcdef1234567',
      DATABASE_URL: 'postgres://db/aera',
      AERA_CREDENTIALS_KEY: KEY,
      AERA_AUTH_EMAIL_PROVIDER: 'resend',
      AERA_RESEND_API_KEY: 're_test',
      AERA_AUTH_EMAIL_FROM: 'AERA <no-reply@aera.test>',
      AERA_PUBLIC_APP_URL: 'https://app.aera.test',
    }
    expect(loadWorkerConfig(complete).mode).toBe('production')
    expect(loadWorkerConfig({ ...complete, AERA_BUILD_SHA: 'ABCDEF1234567' }).buildSha).toBe(
      'abcdef1234567',
    )
    expect(() => loadWorkerConfig({ ...complete, AERA_BUILD_SHA: 'latest' })).toThrow(
      /AERA_BUILD_SHA/,
    )
    expect(() => loadWorkerConfig({ ...complete, AERA_BUILD_SHA: undefined })).toThrow(
      /AERA_BUILD_SHA/,
    )
    expect(() => loadWorkerConfig({ ...complete, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/)
    expect(() => loadWorkerConfig({ ...complete, AERA_CREDENTIALS_KEY: undefined })).toThrow(/KEY/)
    expect(() => loadWorkerConfig({ ...complete, AERA_CREDENTIALS_KEY: 'short' })).toThrow(
      /32 bytes/,
    )
    expect(() => loadWorkerConfig({ ...complete, AERA_RESEND_API_KEY: undefined })).toThrow(
      /AERA_RESEND_API_KEY/,
    )
    expect(() => loadWorkerConfig({ ...complete, AERA_AUTH_EMAIL_PROVIDER: 'smtp' })).toThrow(
      /AERA_AUTH_EMAIL_PROVIDER/,
    )
    expect(() => loadWorkerConfig({ ...complete, AERA_PUBLIC_APP_URL: 'http://app.aera.test' })).toThrow(
      /AERA_PUBLIC_APP_URL/,
    )
    expect(() => loadWorkerConfig({ ...complete, AERA_REST_EGRESS_ALLOWLIST: '*' })).toThrow()
    expect(() => loadWorkerConfig({ AERA_ENV: 'prod' })).toThrow(/Unknown AERA_ENV/)
  })

  it('keeps REST egress to public HTTPS unless an operator allowlists exact endpoints', () => {
    expect(loadWorkerConfig({}).restEgress.allowlist).toEqual([])
    expect(
      loadWorkerConfig({ AERA_REST_EGRESS_ALLOWLIST: '127.0.0.1:9100' }).restEgress.allowlist,
    ).toEqual(['127.0.0.1:9100'])
    expect(
      loadWorkerConfig({
        AERA_REST_EGRESS_NAT64_PREFIXES: '2606:4700:1234:5678::/64',
      }).restEgress.nat64Prefixes,
    ).toEqual(['2606:4700:1234:5678::/64'])
  })
})
