import { describe, expect, it, vi } from 'vitest'
import {
  MOYSKLAD_VENDOR_STATUS_ORIGIN,
  notifyMoyskladVendorActivated,
} from './moysklad-vendor-activation'

const config = {
  appId: 'a3d44964-cc2d-4000-a3b5-33914bfb0dc6',
  appUid: 'aera.aera',
  secretKey: 'fixture-only-secret-at-least-32-characters',
}
const accountId = 'c4712db3-1c98-41a9-a1e0-9c4f9834c721'
const now = new Date('2026-11-14T11:00:00.000Z')

describe('MoySklad Vendor Activated delivery — API only', () => {
  it('uses the fixed Vendor host, app/account binding and short-lived service JWT', async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(
        MOYSKLAD_VENDOR_STATUS_ORIGIN +
        `/api/vendor/1.0/apps/${config.appId}/${accountId}/status`,
      )
      expect(init?.method).toBe('PUT')
      expect(init?.redirect).toBe('error')
      expect(init?.cache).toBe('no-store')
      expect(init?.body).toBe(JSON.stringify({ status: 'Activated' }))
      expect(init?.headers).toMatchObject({
        'content-type': 'application/json',
      })
      const authorization = String((init?.headers as Record<string, string>).authorization)
      const [head, body, signature] = authorization.slice(7).split('.')
      expect(authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/)
      expect(head).toBeTruthy()
      expect(signature).toBeTruthy()
      const payload = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))
      expect(payload.sub).toBe(config.appUid)
      expect(payload.exp - payload.iat).toBe(300)
      return new Response(null, { status: 204 })
    })
    expect(await notifyMoyskladVendorActivated(config, config.appId, accountId, fetcher, now))
      .toBe(true)
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it('never treats HTTP 200 SettingsRequired, malformed or oversize responses as Activated', async () => {
    const caller = (response: Response) => notifyMoyskladVendorActivated(
      config, config.appId, accountId, async () => response, now,
    )
    expect(await caller(Response.json({ status: 'Activated' }))).toBe(true)
    expect(await caller(Response.json({ status: 'SettingsRequired' }))).toBe(false)
    expect(await caller(Response.json({ status: 'Suspended' }))).toBe(false)
    expect(await caller(Response.json({ success: true }))).toBe(false)
    expect(await caller(new Response('not-json', {
      status: 200, headers: { 'content-type': 'application/json' },
    }))).toBe(false)
    expect(await caller(new Response('x'.repeat(2_049) + '{"status":"Activated"}', {
      status: 200, headers: { 'content-type': 'application/json' },
    }))).toBe(false)
    expect(await caller(new Response('{"status":"Activated"}', {
      status: 200, headers: {
        'content-type': 'application/json', 'content-length': '999999',
      },
    }))).toBe(false)
  })

  it('fails closed for foreign identities, provider error and transport failure', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 403 }))
    expect(await notifyMoyskladVendorActivated(config, 'a3d44964-cc2d-4000-a3b5-33914bfb0dc7', accountId, fetcher, now)).toBe(false)
    expect(await notifyMoyskladVendorActivated(config, config.appId, '../api', fetcher, now)).toBe(false)
    expect(fetcher).not.toHaveBeenCalled()
    expect(await notifyMoyskladVendorActivated(config, config.appId, accountId, fetcher, now)).toBe(false)
    expect(await notifyMoyskladVendorActivated(config, config.appId, accountId,
      async () => { throw new Error('SECRET NETWORK CONTENT') }, now)).toBe(false)
  })
})
