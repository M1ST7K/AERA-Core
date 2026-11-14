import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  MOYSKLAD_VENDOR_USER_CONTEXT_URL,
  moyskladVendorServiceJwt,
  moyskladAdminFromUserContext,
  isMoyskladSdkToken,
} from './moysklad-vendor-context'

const config = {
  appId: 'a3d44964-cc2d-4000-a3b5-33914bfb0dc6',
  appUid: 'aera.aera',
  secretKey: 'fixture-only-secret-at-least-32-characters',
}
const now = new Date('2026-11-14T11:00:00.000Z')
const accountId = 'c4712db3-1c98-41a9-a1e0-9c4f9834c721'
const approved = { accountId, userId: 'usr-1', userUid: 'owner-uid-1', role: 'admin' }
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('MoySklad Vendor official admin SDK context', () => {
  it('accepts provider-owned opaque token alphabets but rejects control characters', async () => {
    const opaque = 'opaque.token+issued/by=zeus:12345'
    expect(isMoyskladSdkToken(opaque)).toBe(true)
    expect(isMoyskladSdkToken('short')).toBe(false)
    expect(isMoyskladSdkToken('valid-secret\n')).toBe(false)
    expect(isMoyskladSdkToken('x'.repeat(4097))).toBe(false)
    const fetched = vi.fn<typeof fetch>(async (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ token: opaque })
      return json(approved)
    })
    expect(await moyskladAdminFromUserContext(opaque, config, fetched, now))
      .toMatchObject({ accountId, role: 'admin' })
    expect(fetched).toHaveBeenCalledOnce()
  })

  it('signs provider service JWT with appUid, 300s expiry, random per-request JTI', () => {
    const jwt1 = moyskladVendorServiceJwt(config, now)
    const jwt2 = moyskladVendorServiceJwt(config, now)
    const [h, p, signature] = jwt1.split('.')
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString('utf8'))
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString('utf8')))
      .toMatchObject({ alg: 'HS256', typ: 'JWT' })
    expect(payload.sub).toBe(config.appUid)
    expect(payload.exp - payload.iat).toBe(300)
    expect(payload.jti).toMatch(/^[a-f0-9]{64}$/)
    expect(signature).toBe(createHmac('sha256', config.secretKey)
      .update(h + '.' + p).digest('base64url'))
    expect(jwt1).not.toBe(jwt2)
  })

  it('uses exact HTTPS host, no redirects and no returned original SDK token', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(MOYSKLAD_VENDOR_USER_CONTEXT_URL)
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(init?.headers).toMatchObject({
        'content-type': 'application/json',
        accept: 'application/json',
      })
      expect(String((init?.headers as Record<string, string>)?.authorization))
        .toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
      expect(JSON.parse(String(init?.body))).toEqual({ token: 'sdk-user-context-00000000001' })
      return json(approved)
    })
    const result = await moyskladAdminFromUserContext(
      'sdk-user-context-00000000001', config, fetcher, now,
    )
    expect(result).toEqual({ accountId, userUid: 'owner-uid-1', role: 'admin' })
    expect(JSON.stringify(result)).not.toContain('sdk-user-context')
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('refuses worker/cashier/individual roles, no account, malformed provider response and oversized payload', async () => {
    for (const invalid of [
      { ...approved, role: 'worker' }, { ...approved, role: 'cashier' },
      { ...approved, role: 'individual' }, { ...approved, role: 'super-admin' },
      { ...approved, accountId: 'forged' }, { ...approved, userUid: null },
    ]) await expect(moyskladAdminFromUserContext('sdk-user-context-00000000001', config,
      async () => json(invalid), now)).rejects.toThrow('MOYSKLAD_VENDOR_CONTEXT_UNVERIFIED')
    await expect(moyskladAdminFromUserContext('sdk-user-context-00000000001', config,
      async () => new Response('x'.repeat(20_000), {
        headers: { 'content-type': 'application/json' },
      }), now)).rejects.toThrow('MOYSKLAD_VENDOR_CONTEXT_UNVERIFIED')
  })

  it('does not leak provider errors, tokens or make calls for malformed SDK token', async () => {
    const transport = vi.fn<typeof fetch>(async () => json({ privateToken: 'SENSITIVE' }, 401))
    await expect(moyskladAdminFromUserContext('sdk-user-context-00000000001', config,
      transport, now)).rejects.toThrow('MOYSKLAD_VENDOR_CONTEXT_UNVERIFIED')
    expect(transport).toHaveBeenCalledOnce()
    await expect(moyskladAdminFromUserContext('bad\rsecret', config, transport, now))
      .rejects.toThrow('MOYSKLAD_VENDOR_CONTEXT_UNVERIFIED')
    expect(transport).toHaveBeenCalledOnce()
    await expect(moyskladAdminFromUserContext('sdk-user-context-00000000001', config,
      async () => { throw new Error('PRIVATE NETWORK DETAIL') }, now))
      .rejects.toThrow('MOYSKLAD_VENDOR_CONTEXT_UNVERIFIED')
  })
})
