import { describe, expect, it } from 'vitest'
import { HttpError } from './http'
import { airtableBatchPublicErrorCode } from './oauth'

describe('Airtable multi-table safe diagnostic projection', () => {
  it.each([
    'MAPPING_INVALID', 'ENTITLEMENT_EXCEEDED', 'SOURCE_ALREADY_CONNECTED',
    'SOURCE_IDENTITY_UNVERIFIED', 'SOURCE_AUTH_SCOPE_MISSING',
    'SOURCE_PROVIDER_SCHEMA_CHANGED', 'SOURCE_RATE_LIMITED',
  ])('preserves the server-normalized diagnostic %s', (code) => {
    const failure = new HttpError(422, code, 'errors.validation', {
      'records.credential': 'SECRET_MUST_NOT_ESCAPE',
    })
    expect(airtableBatchPublicErrorCode(failure)).toBe(code)
  })

  it('never forwards arbitrary thrown provider errors or fields', () => {
    expect(airtableBatchPublicErrorCode(new Error('token=secret'))).toBe('SOURCE_CONNECT_FAILED')
    expect(airtableBatchPublicErrorCode(new HttpError(500, 'BAD;token=x',
      'errors.validation'))).toBe('SOURCE_CONNECT_FAILED')
    // Regex-shaped unknown implementation codes are not part of the public contract.
    expect(airtableBatchPublicErrorCode(new HttpError(500, 'SOURCE_INTERNAL_DB_SECRET',
      'errors.validation'))).toBe('SOURCE_CONNECT_FAILED')
  })
})
