import { describe, expect, it } from 'vitest'
import {
  ASK_CANONICAL_FIELD_TYPES,
  ASK_FIELD_PURPOSE,
  isAskCanonicalFieldScope,
} from '@aera/domain'
import {
  ASK_FIELD_CONSENT_CONFIRMATION,
  validAskFieldConsentBody,
  validAskFieldInspectArgs,
} from './ask-aera-field-read'

describe('ASK field/purpose authorization catalog', () => {
  it('has a fixed documented first-party read purpose, with no LLM or arbitrary provider field', () => {
    expect(ASK_FIELD_PURPOSE).toBe('first_party_answer')
    expect(Object.keys(ASK_CANONICAL_FIELD_TYPES)).toContain('amount')
    expect(Object.keys(ASK_CANONICAL_FIELD_TYPES)).toContain('displayLabel')
    expect(Object.keys(ASK_CANONICAL_FIELD_TYPES)).not.toContain('identifiers')
    expect(Object.keys(ASK_CANONICAL_FIELD_TYPES)).not.toContain('rawPayload')
    expect(Object.keys(ASK_CANONICAL_FIELD_TYPES)).not.toContain('token')
    expect(isAskCanonicalFieldScope('marketing_performance',
      ['campaignName', 'spend', 'impressions'])).toBe(true)
    expect(isAskCanonicalFieldScope('payment', ['amount', 'confirmed'])).toBe(true)
    expect(isAskCanonicalFieldScope('payment', ['campaignName'])).toBe(false)
    expect(isAskCanonicalFieldScope('customer', ['identifiers'])).toBe(false)
    expect(isAskCanonicalFieldScope('payment', ['__proto__'])).toBe(false)
    expect(isAskCanonicalFieldScope('payment', ['amount', 'amount'])).toBe(false)
    expect(isAskCanonicalFieldScope('payment', [])).toBe(false)
  })

  it('accepts only scoped canonical record identifiers and already-declared fields', () => {
    const valid = {
      connectionId: 'source_abc',
      canonicalType: 'payment',
      recordId: 'rec_abc-123',
      fields: ['amount', 'confirmed'],
    }
    expect(validAskFieldInspectArgs(valid)).toBe(true)
    expect(validAskFieldInspectArgs({ ...valid, url: 'https://evil.test' })).toBe(false)
    expect(validAskFieldInspectArgs({ ...valid, fields: ['apiKey'] })).toBe(false)
    expect(validAskFieldInspectArgs({ ...valid, fields: ['amount', 'amount'] })).toBe(false)
    expect(validAskFieldInspectArgs({ ...valid, fields: ['amount'], sql: 'SELECT *' })).toBe(false)
    expect(validAskFieldInspectArgs({ ...valid, connectionId: '../foreign' })).toBe(false)
    expect(validAskFieldInspectArgs({ ...valid, recordId: 'foo\nbar' })).toBe(false)
    expect(validAskFieldInspectArgs({ ...valid, canonicalType: '__proto__' })).toBe(false)
  })

  it('requires explicit isolated owner confirmation and refuses model-disclosure purpose', () => {
    const valid = {
      connectionId: 'conn_1',
      canonicalType: 'payment',
      fields: ['amount'],
      expiresAt: '2026-11-10T09:00:00.000Z',
      confirmation: ASK_FIELD_CONSENT_CONFIRMATION,
    }
    expect(validAskFieldConsentBody(valid)).toBe(true)
    expect(validAskFieldConsentBody({ ...valid, confirmation: 'да' })).toBe(false)
    expect(validAskFieldConsentBody({ ...valid, purpose: 'model_disclosure' })).toBe(false)
    expect(validAskFieldConsentBody({ ...valid, recordId: 'rec_1' })).toBe(false)
    expect(validAskFieldConsentBody({ ...valid, expiresAt: 'tomorrow' })).toBe(false)
    expect(validAskFieldConsentBody({ ...valid, fields: ['amount', 'customerEmail'] })).toBe(false)
  })
})
