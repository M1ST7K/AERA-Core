import { describe, expect, it } from 'vitest'
import { HttpError } from './http'
import { DraftError } from '@aera/connector-rest'
import { createAirtableBatchPacer } from './airtable-discovery'
import {
  airtableBatchPublicErrorCode,
  airtableBatchTypeErrorDiagnostic,
  airtableBatchFailureClass,
  airtableProbePublicErrorCode,
} from './oauth'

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

describe('Opaque Airtable diagnostic privacy', () => {
  it('retains only a fixed error class and recognized field-code from the REST probe', () => {
    expect(
      airtableBatchFailureClass(
        new DraftError({
          'resources.records': 'SYNC_FAILED',
          'secrets.credentials': 'Bearer token-secret',
        }),
      ),
    ).toEqual({ kind: 'draft_error', probeCode: 'SYNC_FAILED' })
    expect(
      airtableBatchFailureClass(
        new DraftError({
          'resources.records': 'Bearer token-secret',
        }),
      ),
    ).toEqual({ kind: 'draft_error', probeCode: null })
    expect(
      airtableBatchFailureClass(
        new HttpError(502, 'SOURCE_SECRET_PROVIDER_MESSAGE', 'errors.validation'),
      ),
    ).toEqual({ kind: 'http_error', probeCode: null })
    expect(airtableBatchFailureClass(new TypeError('token-secret'))).toEqual({
      kind: 'type_error',
      probeCode: null,
    })
    expect(
      airtableBatchFailureClass({ name: 'TypeError', message: 'Bearer token-secret' }),
    ).toEqual({ kind: 'other', probeCode: null })
  })
})

describe('Airtable activation TypeError server diagnostics', () => {
  it('retains only a bounded source position and phase, not credentials or provider output', () => {
    const failure = new TypeError('Bearer access-token-secret from private payload')
    failure.stack = [
      'TypeError: Bearer access-token-secret from private payload',
      '    at activate (file:///srv/aera/apps/api/dist/oauth.js:1293:12)',
      '    at fetch (https://provider.invalid?token=secret)',
      '    at app (src/values.ts:42:7)',
      '    at unsafe (oauth.js:21:3) token=secret',
    ].join('\n')
    const detail = airtableBatchTypeErrorDiagnostic(failure, 'persistence')
    expect(detail).toEqual({
      kind: 'TypeError',
      phase: 'persistence',
      frames: ['oauth.js:1293:12', 'values.ts:42:7'],
    })
    const printed = JSON.stringify(detail)
    expect(printed).not.toContain('access-token-secret')
    expect(printed).not.toContain('provider.invalid')
    expect(printed).not.toContain('token=secret')
  })

  it('does not log non-TypeErrors or arbitrary stacks as a TypeError', () => {
    expect(airtableBatchTypeErrorDiagnostic(new Error('password'), 'probe')).toBeNull()
    const noStack = new TypeError('secret')
    noStack.stack = 'TypeError: secret'
    expect(airtableBatchTypeErrorDiagnostic(noStack, 'credentials')).toEqual({
      kind: 'TypeError',
      phase: 'credentials',
      frames: [],
    })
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

describe('Airtable same-base batch pacing (no provider requests or credentials)', () => {
  it('spreads five reads on one base across the provider per-second window', async () => {
    let at = 1_000
    const waits: number[] = []
    const pace = createAirtableBatchPacer(
      () => at,
      async (ms) => {
        waits.push(ms)
        at += ms
      },
    )
    const starts: number[] = []
    for (let i = 0; i < 5; i++) {
      await pace('app11111111111111')
      starts.push(at)
    }
    expect(starts).toEqual([1000, 1300, 1600, 1900, 2200])
    expect(waits).toEqual([300, 300, 300, 300])
  })

  it('does not slow unrelated bases or infer an upstream 429 resolved', async () => {
    let at = 5_000
    const waits: number[] = []
    const pace = createAirtableBatchPacer(
      () => at,
      async (ms) => {
        waits.push(ms)
        at += ms
      },
    )
    await pace('app11111111111111')
    await pace('app22222222222222')
    expect(at).toBe(5000)
    await pace('app11111111111111')
    expect(at).toBe(5300)
    expect(waits).toEqual([300])
  })
})
