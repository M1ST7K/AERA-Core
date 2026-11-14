import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  MOYSKLAD_VENDOR_USER_CONTEXT_URL,
  MoyskladVendorContextError,
  exchangeMoyskladVendorUserContext,
  moyskladVendorServiceJwt,
} from './moysklad-vendor-user-context'

const config = {
  appId: '456c672a-10d3-4921-8ecc-a1c765044c6a',
  appUid: 'aera.vendor',
  secretKey: 'fixture-vendor-standalone-secret-at-least-32',
}
const at = new Date('2026-11-14T12:00:00.000Z')
const token = 'fixture-onetime-sdk-usercontext-token'
const context = {
  accountId: '01234567-89ab-4cde-8fab-112233445566',
  userId: 'provider-user-12',
  userUid: 'partner-member@company',
  role: 'admin',
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

describe('official MoySklad Vendor user-context proof', () => {
  it('signs short-lived HS256 service JWT with appUid and distinct unique jti', () => {
    const first = moyskladVendorServiceJwt(config, at)
    const second = moyskladVendorServiceJwt(config, at)
    expect(first).not.toBe(second)
    for (const jwt of [first, second]) {
      const [head, payload, sig] = jwt.split('.')
      expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({
        alg: 'HS256', typ: 'JWT',
      })
      const body = JSON.parse(Buffer.from(payload!, 'base64url').toString())
      expect(body).toMatchObject({
        sub: config.appUid,
        iat: Math.floor(at.getTime() / 1000),
        exp: Math.floor(at.getTime() / 1000) + 300,
      })
      expect(body.jti).toMatch(/^[a-f0-9]{64}$/)
      expect(sig).toBe(createHmac('sha256', config.secretKey)
        .update(head! + '.' + payload!).digest('base64url'))
    }
  })

  it('exchanges ONLY through fixed official provider host and accepts admin proof', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(context))
    const proof = await exchangeMoyskladVendorUserContext(token, config, fetcher, at)
    expect(proof).toEqual({
      ...context,
      role: 'admin',
      isAdmin: true,
    })
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe(MOYSKLAD_VENDOR_USER_CONTEXT_URL)
    expect(init?.method).toBe('POST')
    expect(init?.redirect).toBe('error')
    expect(init?.headers).toMatchObject({
      'content-type': 'application/json', accept: 'application/json',
    })
    expect(JSON.parse(String(init?.body))).toEqual({ token })
    expect(String((init?.headers as Record<string, string>).authorization))
      .toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  })

  it('never grants ownership to worker, cashier, individual or unknown role', async () => {
    for (const role of ['worker', 'cashier', 'individual', 'newRole', null]) {
      const proof = await exchangeMoyskladVendorUserContext(token, config,
        async () => json({ ...context, role }), at)
      expect(proof.isAdmin).toBe(false)
      expect(proof.role).toBe(role === 'worker' || role === 'cashier'
        ? role : 'individual')
    }
  })

  it('rejects browser-injected accountId, invalid provider payload or non-200 response', async () => {
    for (const raw of [
      { ...context, accountId: 'another-person' },
      { ...context, accountId: 'https://evil.invalid' },
      { ...context, userId: '' },
      { ...context, userUid: null },
      null,
      { error: { code: 1001 } },
    ]) {
      await expect(exchangeMoyskladVendorUserContext(token, config,
        async () => json(raw), at)).rejects.toThrow(MoyskladVendorContextError)
    }
    await expect(exchangeMoyskladVendorUserContext(token, config,
      async () => json(context, 403), at)).rejects.toThrow(MoyskladVendorContextError)
  })

  it('never sends unsafe tokens or logs private details on rejection', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json(context))
    for (const bad of ['', 'a', 'bad\nAuthorization: steal', 'x'.repeat(4098)]) {
      await expect(exchangeMoyskladVendorUserContext(bad, config, fetcher, at))
        .rejects.toThrow('MOYSKLAD_VENDOR_USER_CONTEXT_UNVERIFIED')
    }
    expect(fetcher).not.toHaveBeenCalled()
    await expect(exchangeMoyskladVendorUserContext(token, config,
      async () => { throw new Error('private-identifier-in-transport') }, at))
      .rejects.toThrow('MOYSKLAD_VENDOR_USER_CONTEXT_UNVERIFIED')
    await expect(exchangeMoyskladVendorUserContext(token, config,
      async () => new Response('x'.repeat(20_000), {
        headers: { 'content-type': 'application/json' },
      }), at)).rejects.toThrow('MOYSKLAD_VENDOR_USER_CONTEXT_UNVERIFIED')
  })
})
