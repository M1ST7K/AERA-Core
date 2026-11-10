import { describe, expect, it } from 'vitest'
import { yandexDirectHttpError } from '@aera/connector-rest'
import { yandexDirectProbePublicErrorCode } from './oauth'

describe('Yandex Direct: provider errors must not become form validation errors', () => {
  it.each([
    [58, 'PROVIDER_APP_APPROVAL_REQUIRED', 'SOURCE_PROVIDER_APP_APPROVAL_REQUIRED'],
    [53, 'AUTH_INVALID', 'SOURCE_AUTH_INVALID'],
    [54, 'AUTH_SCOPE_MISSING', 'SOURCE_AUTH_SCOPE_MISSING'],
  ])('preserves normalized Reports error %i through the public OAuth response', (providerCode, internalCode, publicCode) => {
    const cause = yandexDirectHttpError({
      status: 403,
      headers: {},
      body: { error: { error_code: providerCode, error_string: 'secret must not surface' } },
      bytes: 0,
      durationMs: 0,
    })
    expect(cause.code).toBe(internalCode)
    expect(yandexDirectProbePublicErrorCode({ 'resources.campaign_days': cause.code })).toBe(publicCode)
    expect(publicCode).not.toContain('secret')
  })

  it('never projects unrelated fields, multiple errors or arbitrary provider strings', () => {
    expect(yandexDirectProbePublicErrorCode({})).toBeNull()
    expect(yandexDirectProbePublicErrorCode({ 'resources.other': 'PROVIDER_APP_APPROVAL_REQUIRED' })).toBeNull()
    expect(yandexDirectProbePublicErrorCode({
      'resources.campaign_days': 'PROVIDER_APP_APPROVAL_REQUIRED',
      'secrets.token': 'DO_NOT_LEAK',
    })).toBeNull()
    expect(yandexDirectProbePublicErrorCode({ 'resources.campaign_days': 'token-secret' })).toBeNull()
    expect(yandexDirectProbePublicErrorCode({ 'resources.campaign_days': '__proto__' })).toBeNull()
    expect(yandexDirectProbePublicErrorCode({
      'resources.campaign_days': 'VALIDATION_FAILED',
    })).toBe('SOURCE_VALIDATION_FAILED')
  })
})
