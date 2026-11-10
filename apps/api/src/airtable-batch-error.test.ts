import { describe, expect, it } from 'vitest'
import { HttpError } from './http'
import { airtableBatchPublicErrorCode, airtableProbePublicErrorCode } from './oauth'

describe('Airtable multi-table safe diagnostic projection', () => {
  it.each([
    'MAPPING_INVALID',
    'ENTITLEMENT_EXCEEDED',
    'SOURCE_ALREADY_CONNECTED',
    'SOURCE_IDENTITY_UNVERIFIED',
    'SOURCE_AUTH_SCOPE_MISSING',
    'SOURCE_PROVIDER_SCHEMA_CHANGED',
    'SOURCE_RATE_LIMITED',
  ])('preserves the server-normalized diagnostic %s', (code) => {
    const failure = new HttpError(422, code, 'errors.validation', {
      'records.credential': 'SECRET_MUST_NOT_ESCAPE',
    })
    expect(airtableBatchPublicErrorCode(failure)).toBe(code)
  })

  it('never forwards arbitrary thrown provider errors or fields', () => {
    expect(airtableBatchPublicErrorCode(new Error('token=secret'))).toBe('SOURCE_CONNECT_FAILED')
    expect(
      airtableBatchPublicErrorCode(new HttpError(500, 'BAD;token=x', 'errors.validation')),
    ).toBe('SOURCE_CONNECT_FAILED')
    // Regex-shaped unknown implementation codes are not part of the public contract.
    expect(
      airtableBatchPublicErrorCode(
        new HttpError(500, 'SOURCE_INTERNAL_DB_SECRET', 'errors.validation'),
      ),
    ).toBe('SOURCE_CONNECT_FAILED')
  })
})

describe('Airtable probe error-class preservation', () => {
  it.each([
    ['AUTH_INVALID', 'SOURCE_AUTH_INVALID'],
    ['AUTH_EXPIRED', 'SOURCE_AUTH_EXPIRED'],
    ['AUTH_REVOKED', 'SOURCE_AUTH_REVOKED'],
    ['AUTH_SCOPE_MISSING', 'SOURCE_AUTH_SCOPE_MISSING'],
    ['RATE_LIMITED', 'SOURCE_RATE_LIMITED'],
    ['PROVIDER_UNAVAILABLE', 'SOURCE_PROVIDER_UNAVAILABLE'],
    ['PROVIDER_SCHEMA_CHANGED', 'SOURCE_PROVIDER_SCHEMA_CHANGED'],
  ])(
    'passes normalized record-read failure %s through the public batch allowlist',
    (internal, publicCode) => {
      const code = airtableProbePublicErrorCode({ 'resources.records': internal })
      expect(code).toBe(publicCode)
      expect(airtableBatchPublicErrorCode(new HttpError(422, code!, 'errors.validation'))).toBe(
        publicCode,
      )
    },
  )

  it('does not reveal untrusted probe messages, unknown codes, unrelated fields or multiple errors', () => {
    expect(
      airtableProbePublicErrorCode({ 'resources.records': 'PROVIDER_RESPONSE_token=x' }),
    ).toBeNull()
    expect(airtableProbePublicErrorCode({ 'resources.token': 'AUTH_INVALID' })).toBeNull()
    expect(
      airtableProbePublicErrorCode({
        'resources.records': 'AUTH_SCOPE_MISSING',
        'secrets.token': 'SECRET_MUST_NOT_ESCAPE',
      }),
    ).toBeNull()
    expect(airtableProbePublicErrorCode({ 'resources.records': '__proto__' })).toBeNull()
    expect(airtableProbePublicErrorCode({})).toBeNull()
  })
})
