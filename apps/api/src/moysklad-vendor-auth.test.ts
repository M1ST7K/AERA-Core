import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  isExpectedMoyskladAppId,
  loadMoyskladVendorConfig,
  MoyskladVendorAuthError,
  verifyMoyskladVendorJwt,
  type MoyskladVendorReplayStore,
} from './moysklad-vendor-auth'

const APP_ID = '146d9605-e646-489c-b8c0-403a341a396d'
const APP_UID = 'aera.aera'
const SECRET = 'local-fixture-not-the-real-key-1234567890_abcdef'
const NOW = new Date('2026-11-11T12:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)
const config = { appId: APP_ID, appUid: APP_UID, secretKey: SECRET }

const encode = (object: Record<string, unknown>) => Buffer.from(JSON.stringify(object)).toString('base64url')

function signedJwt(
  payload: Record<string, unknown> = { iat: NOW_SECONDS, exp: NOW_SECONDS + 180, jti: 'valid-event-1' },
  header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' },
  secret = SECRET,
): string {
  const data = encode(header) + '.' + encode(payload)
  return data + '.' + createHmac('sha256', secret).update(data).digest('base64url')
}

function replayStore(): MoyskladVendorReplayStore {
  const seen = new Set<string>()
  return {
    async consumeUniqueJti(jti) {
      if (seen.has(jti)) return false
      seen.add(jti)
      return true
    },
  }
}

describe('MoySklad Vendor API authentication boundary', () => {
  it('loads a complete app-specific configuration and requires a server-side secret', () => {
    const settings = loadMoyskladVendorConfig({
      AERA_MOYSKLAD_VENDOR_APP_ID: APP_ID,
      AERA_MOYSKLAD_VENDOR_APP_UID: APP_UID,
      AERA_MOYSKLAD_VENDOR_SECRET_KEY: SECRET,
    })
    expect(settings).toEqual(config)
    expect(loadMoyskladVendorConfig({})).toBeUndefined()
    expect(() => loadMoyskladVendorConfig({
      AERA_MOYSKLAD_VENDOR_APP_ID: APP_ID,
      AERA_MOYSKLAD_VENDOR_APP_UID: APP_UID,
    })).toThrow(/SECRET_KEY/)
    expect(isExpectedMoyskladAppId(APP_ID.toUpperCase(), config)).toBe(true)
    expect(isExpectedMoyskladAppId('00000000-0000-4000-8000-000000000000', config)).toBe(false)
  })

  it('accepts an authentic unexpired HS256 request exactly once', async () => {
    const replay = replayStore()
    const bearer = 'Bearer ' + signedJwt()
    await expect(verifyMoyskladVendorJwt(bearer, config, replay, NOW))
      .resolves.toMatchObject({ jti: 'valid-event-1', issuedAt: NOW_SECONDS })
    await expect(verifyMoyskladVendorJwt(bearer, config, replay, NOW))
      .rejects.toMatchObject({ code: 'VENDOR_JWT_REPLAY' })
  })

  it('rejects wrong signatures, unsigned algorithms, malformed tokens and absent authorization', async () => {
    const invalid = [
      undefined,
      '',
      'bearer ' + signedJwt(),
      'Bearer ' + signedJwt(undefined, undefined, 'different-test-secret-1234567890'),
      'Bearer ' + signedJwt(undefined, { alg: 'none', typ: 'JWT' }),
      'Bearer abc.def.ghi',
      'Bearer ' + signedJwt() + '.more',
    ]
    for (const header of invalid) {
      await expect(verifyMoyskladVendorJwt(header, config, replayStore(), NOW))
        .rejects.toBeInstanceOf(MoyskladVendorAuthError)
    }
  })

  it('rejects expired, stale, future-issued and inconsistent expiry tokens', async () => {
    const invalidPayloads = [
      { iat: NOW_SECONDS - 301, jti: 'stale' },
      { iat: NOW_SECONDS - 300, exp: NOW_SECONDS - 10, jti: 'expired' },
      { iat: NOW_SECONDS + 61, exp: NOW_SECONDS + 100, jti: 'future' },
      { iat: NOW_SECONDS, exp: NOW_SECONDS, jti: 'zero' },
      { iat: NOW_SECONDS, exp: NOW_SECONDS + 60, jti: '' },
      { iat: NOW_SECONDS, exp: NOW_SECONDS + 60 },
    ]
    for (const body of invalidPayloads) {
      await expect(verifyMoyskladVendorJwt('Bearer ' + signedJwt(body), config, replayStore(), NOW))
        .rejects.toMatchObject({ code: 'INVALID_VENDOR_JWT' })
    }
  })

  it('never uses the production key in tests or emits it in error messages', async () => {
    await expect(verifyMoyskladVendorJwt('Bearer invalid', config, replayStore(), NOW))
      .rejects.toMatchObject({ message: 'INVALID_VENDOR_JWT' })
  })
})
