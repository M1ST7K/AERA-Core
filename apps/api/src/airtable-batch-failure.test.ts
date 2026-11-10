import { describe, expect, it } from 'vitest'
import { airtableBatchFailureCode } from './airtable-batch-failure'

describe('Airtable batch public diagnostics', () => {
  it('preserves only known actionable server error classes', () => {
    expect(airtableBatchFailureCode('MAPPING_INVALID')).toBe('MAPPING_INVALID')
    expect(airtableBatchFailureCode('ENTITLEMENT_EXCEEDED')).toBe('ENTITLEMENT_EXCEEDED')
    expect(airtableBatchFailureCode('SOURCE_AUTH_SCOPE_MISSING')).toBe('SOURCE_AUTH_SCOPE_MISSING')
    expect(airtableBatchFailureCode('SOURCE_IDENTITY_UNVERIFIED')).toBe('SOURCE_IDENTITY_UNVERIFIED')
    expect(airtableBatchFailureCode('SOURCE_ALREADY_CONNECTED')).toBe('SOURCE_ALREADY_CONNECTED')
  })

  it('never forwards unexpected errors or provider messages to the browser', () => {
    expect(airtableBatchFailureCode('')).toBe('SOURCE_CONNECT_FAILED')
    expect(airtableBatchFailureCode('Bearer secret')).toBe('SOURCE_CONNECT_FAILED')
    expect(airtableBatchFailureCode('SQLSTATE_23505')).toBe('SOURCE_CONNECT_FAILED')
    expect(airtableBatchFailureCode('https://airtable.com/secret')).toBe('SOURCE_CONNECT_FAILED')
  })
})
