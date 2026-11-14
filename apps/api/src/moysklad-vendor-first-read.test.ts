import { describe, expect, it, vi } from 'vitest'
import {
  MOYSKLAD_VENDOR_APP_PROOF_URL,
  MOYSKLAD_VENDOR_FIRST_ORDER_URL,
  probeMoyskladVendorRead,
} from './moysklad-vendor-first-read'

const config = {
  appId: 'a3d44964-cc2d-4000-a3b5-33914bfb0dc6',
  appUid: 'aera.aera',
  secretKey: 'fixture-only-secret-at-least-32-characters',
}
const account = 'c4712db3-1c98-41a9-a1e0-9c4f9834c721'
const appInstance = 'a4712db3-1c98-41a9-a1e0-9c4f9834c722'
const order = 'b4712db3-1c98-41a9-a1e0-9c4f9834c723'
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const application = { appUid: 'aera.aera@fixtureaccount', id: appInstance, meta: { type: 'application' } }
const orders = { rows: [{ id: order, accountId: account }], meta: { size: 1, offset: 0, limit: 1 } }

describe('Vendor source first read — fixed host and provider-owned account evidence', () => {
  it('reads only official Vendor context + 1 customer order; does not pretend initial sync completed', async () => {
    const calls: string[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      calls.push(String(url))
      expect(init?.method).toBe('GET')
      expect(init?.redirect).toBe('error')
      expect(init?.headers).toEqual({
        authorization: 'Bearer customer-vendor-token',
        accept: 'application/json;charset=utf-8',
      })
      return json(calls.length === 1 ? application : orders)
    })
    expect(await probeMoyskladVendorRead('customer-vendor-token', account, config, fetcher))
      .toEqual({ applicationId: appInstance, rowsSampled: 1, initialSyncCompleted: false })
    expect(calls).toEqual([MOYSKLAD_VENDOR_APP_PROOF_URL, MOYSKLAD_VENDOR_FIRST_ORDER_URL])
  })

  it('accepts genuinely empty order accounts without fabricating records', async () => {
    let count = 0
    expect(await probeMoyskladVendorRead('customer-vendor-token', account, config,
      async () => json(++count === 1 ? application : { rows: [], meta: { size: 0 } })))
      .toEqual({ applicationId: appInstance, rowsSampled: 0, initialSyncCompleted: false })
  })

  it('rejects foreign token/app/account and fails closed before creating a source', async () => {
    for (const app of [
      { ...application, appUid: 'other.vendor@account' },
      { ...application, id: 'some-bad-id' },
      { ...application, meta: { type: 'employee' } },
    ]) await expect(probeMoyskladVendorRead('customer-vendor-token', account, config,
      async () => json(app))).rejects.toThrow('MOYSKLAD_VENDOR_FIRST_READ_FAILED')
    let n = 0
    await expect(probeMoyskladVendorRead('customer-vendor-token', account, config,
      async () => json(++n === 1 ? application :
        { ...orders, rows: [{ ...orders.rows[0], accountId: 'b4712db3-1c98-41a9-a1e0-9c4f9834c723' }] })))
      .rejects.toThrow('MOYSKLAD_VENDOR_FIRST_READ_FAILED')
  })

  it('rejects 403 permission, network timeout, malformed JSON and oversized responses without exposing PII', async () => {
    await expect(probeMoyskladVendorRead('customer-vendor-token', account, config,
      async () => json({ token: 'SECRET' }, 403)))
      .rejects.toThrow('MOYSKLAD_VENDOR_FIRST_READ_FAILED')
    await expect(probeMoyskladVendorRead('customer-vendor-token', account, config,
      async () => { throw new Error('SECRET NETWORK DETAIL') }))
      .rejects.toThrow('MOYSKLAD_VENDOR_FIRST_READ_FAILED')
    await expect(probeMoyskladVendorRead('customer-vendor-token', account, config,
      async () => new Response('{malformed', {
        status: 200, headers: { 'content-type': 'application/json' },
      }))).rejects.toThrow('MOYSKLAD_VENDOR_FIRST_READ_FAILED')
    await expect(probeMoyskladVendorRead('customer-vendor-token', account, config,
      async () => new Response('a'.repeat(90_000), {
        status: 200, headers: { 'content-type': 'application/json' },
      }))).rejects.toThrow('MOYSKLAD_VENDOR_FIRST_READ_FAILED')
  })
})
