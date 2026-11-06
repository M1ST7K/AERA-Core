import { describe, expect, it } from 'vitest'
import { loadWorkerConfig } from './config'

const KEY = Buffer.alloc(32, 1).toString('base64')

describe('worker configuration', () => {
  it('leaves auto archive OFF by default and rejects ambiguous feature gates', () => {
    expect(loadWorkerConfig({}).moyskladArchiveEnabled).toBe(false)
    expect(loadWorkerConfig({ AERA_MOYSKLAD_ARCHIVE_ENABLED: 'false' }).moyskladArchiveEnabled).toBe(false)
    expect(loadWorkerConfig({ AERA_MOYSKLAD_ARCHIVE_ENABLED: 'true' }).moyskladArchiveEnabled).toBe(true)
    expect(() => loadWorkerConfig({ AERA_MOYSKLAD_ARCHIVE_ENABLED: 'yes' })).toThrow(
      'AERA_MOYSKLAD_ARCHIVE_ENABLED',
    )
  })

  it('fails closed in production without a database or a real key', () => {
    const complete = {
      AERA_ENV: 'production',
      AERA_BUILD_SHA: 'abcdef1234567',
      DATABASE_URL: 'postgres://db/aera',
      AERA_CREDENTIALS_KEY: KEY,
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
