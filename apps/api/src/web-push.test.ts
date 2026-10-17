import { createPublicKey, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  encryptPayload,
  generateVapidKeys,
  isPushEndpoint,
  parseSubscription,
  sendWebPush,
  vapidAuthorization,
  vapidKeysMatch,
} from './web-push'

describe('web push', () => {
  it('encrypts exactly like the RFC 8291 Appendix A example', () => {
    const out = encryptPayload(
      {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      Buffer.from('When I grow up, I want to be a watermelon'),
      {
        privateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
        salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      },
    )
    expect(out.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
  })

  it('signs a VAPID token the push service can verify with the public key', () => {
    const keys = generateVapidKeys()
    expect(vapidKeysMatch(keys)).toBe(true)
    expect(vapidKeysMatch({ ...keys, publicKey: generateVapidKeys().publicKey })).toBe(false)
    const header = vapidAuthorization(
      'https://web.push.apple.com/QGuQyavXutnMH...',
      keys,
      'mailto:info@aera-platform.ru',
      new Date('2026-10-17T12:00:00Z'),
    )
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!
    expect(k).toBe(keys.publicKey)
    const [h, c, s] = token!.split('.')
    const claims = JSON.parse(Buffer.from(c!, 'base64url').toString())
    expect(claims).toMatchObject({
      aud: 'https://web.push.apple.com',
      sub: 'mailto:info@aera-platform.ru',
    })
    expect(claims.exp).toBe(Math.floor(Date.parse('2026-10-17T12:00:00Z') / 1000) + 12 * 3600)
    const raw = Buffer.from(keys.publicKey, 'base64url')
    const publicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: raw.subarray(1, 33).toString('base64url'),
        y: raw.subarray(33).toString('base64url'),
      },
      format: 'jwk',
    })
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${c}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(s!, 'base64url'),
      ),
    ).toBe(true)
  })

  it('accepts only real push services and well-formed keys', () => {
    expect(isPushEndpoint('https://web.push.apple.com/abc')).toBe(true)
    expect(isPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true)
    expect(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/abc')).toBe(true)
    expect(isPushEndpoint('http://web.push.apple.com/abc')).toBe(false)
    expect(isPushEndpoint('https://169.254.169.254/latest')).toBe(false)
    expect(isPushEndpoint('https://web.push.apple.com.evil.example/abc')).toBe(false)
    expect(isPushEndpoint('https://fcm.googleapis.com:8443/x')).toBe(false)
    const p256dh = generateVapidKeys().publicKey
    const auth = Buffer.alloc(16, 1).toString('base64url')
    expect(
      parseSubscription({ endpoint: 'https://web.push.apple.com/abc', keys: { p256dh, auth } }),
    ).toEqual({
      endpoint: 'https://web.push.apple.com/abc',
      p256dh,
      auth,
    })
    expect(
      parseSubscription({
        endpoint: 'https://web.push.apple.com/abc',
        keys: { p256dh, auth: 'short' },
      }),
    ).toBeNull()
    expect(
      parseSubscription({ endpoint: 'https://example.com/abc', keys: { p256dh, auth } }),
    ).toBeNull()
  })

  it('reports dropped subscriptions so they can be removed', async () => {
    const keys = generateVapidKeys()
    const subscription = {
      endpoint: 'https://web.push.apple.com/abc',
      p256dh: generateVapidKeys().publicKey,
      auth: Buffer.alloc(16, 2).toString('base64url'),
    }
    const calls: RequestInit[] = []
    const reply = (status: number) =>
      (async (_url: unknown, init?: RequestInit) => {
        calls.push(init!)
        return new Response(null, { status })
      }) as typeof fetch
    const options = { keys, subject: 'mailto:info@aera-platform.ru', now: new Date() }
    expect(await sendWebPush(subscription, { title: 'x' }, { ...options, fetch: reply(201) })).toBe(
      'sent',
    )
    expect(await sendWebPush(subscription, { title: 'x' }, { ...options, fetch: reply(410) })).toBe(
      'gone',
    )
    expect(await sendWebPush(subscription, { title: 'x' }, { ...options, fetch: reply(500) })).toBe(
      'failed',
    )
    const headers = calls[0]!.headers as Record<string, string>
    expect(headers['content-encoding']).toBe('aes128gcm')
    expect(headers['authorization']).toMatch(/^vapid t=/)
  })
})
