import { describe, expect, it, vi } from 'vitest'
import { WAZZUP_LABEL_CONTACTS_URL, wazzupLabelReadOnlyProbe } from './wazzup-label-first-read'
import { wazzupLabelContactsHttp } from './wazzup-label-contacts-http'

const AUTH = 'Bearer fixture-customer-oauth-access'
const request = {
  url: WAZZUP_LABEL_CONTACTS_URL,
  headers: { authorization: AUTH, accept: 'application/json' },
} as const
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('Wazzup Label fixed-host contacts-only transport', () => {
  it('only GETs the documented customer Bearer endpoint with redirects disabled', async () => {
    const fetcher = vi.fn<typeof fetch>(async () =>
      json({
        data: [{ id: 'fixture-contact', name: 'SECRET-PII-NAME' }],
      }),
    )
    const transport = wazzupLabelContactsHttp(fetcher)
    expect(await wazzupLabelReadOnlyProbe('fixture-customer-oauth-access', transport)).toEqual({
      contactsSampled: 1,
      accountIdentityVerified: false,
      initialSyncVerified: false,
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('https://tech.wazzup24.com/v2/contacts?offset=0&limit=1')
    expect(init?.method).toBe('GET')
    expect(init?.headers).toEqual(request.headers)
    expect(init?.redirect).toBe('error')
    expect(init?.cache).toBe('no-store')
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    expect(JSON.stringify(init)).not.toContain('Basic')
  })

  it('returns empty customer contacts as a capability check, never account identity or sync', async () => {
    const result = await wazzupLabelReadOnlyProbe(
      'customer-access',
      wazzupLabelContactsHttp(async () => json({ data: [] })),
    )
    expect(result).toEqual({
      contactsSampled: 0,
      accountIdentityVerified: false,
      initialSyncVerified: false,
    })
  })

  it('rejects arbitrary target URLs, injected request headers and Basic credentials without fetch', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => json({ data: [] }))
    const client = wazzupLabelContactsHttp(fetcher)
    const bad = [
      { ...request, url: 'https://attacker.invalid/steal' },
      { ...request, url: 'https://tech.wazzup24.com/v2/accounts' },
      { ...request, url: 'https://tech.wazzup24.com/v2/channels' },
      { ...request, headers: { ...request.headers, authorization: 'Basic fixture' } },
      { ...request, headers: { ...request.headers, authorization: AUTH + '\nInjected' } },
      { ...request, headers: { ...request.headers, 'x-leak': 'yes' } },
    ]
    for (const input of bad) {
      await expect(client(input as unknown as typeof request)).rejects.toThrow(
        'WAZZUP_LABEL_CONTACT_READ_FAILED',
      )
    }
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('passes through only 401/403 status and never provider error bodies', async () => {
    for (const status of [401, 403, 429, 500]) {
      const response = await wazzupLabelContactsHttp(async () =>
        json({ access_token: 'PROVIDER-SECRET-MUST-NOT-LEAK' }, status),
      )(request)
      expect(response).toEqual({ status, body: null })
      expect(JSON.stringify(response)).not.toContain('PROVIDER-SECRET')
    }
  })

  it('fails closed on invalid content type, bad JSON and declared or actual oversized bodies', async () => {
    const cases = [
      new Response('PII', { headers: { 'content-type': 'text/plain' } }),
      new Response('{not-json', { headers: { 'content-type': 'application/json' } }),
      new Response('{}', {
        headers: { 'content-type': 'application/json', 'content-length': '65537' },
      }),
      new Response('x'.repeat(66_000), { headers: { 'content-type': 'application/json' } }),
      new Response(null, { status: 200, headers: { 'content-type': 'application/json' } }),
    ]
    for (const response of cases) {
      await expect(wazzupLabelContactsHttp(async () => response)(request)).rejects.toThrow(
        'WAZZUP_LABEL_CONTACT_READ_FAILED',
      )
    }
  })

  it('does not forward fetch exceptions, even if they contain a customer token', async () => {
    await expect(
      wazzupLabelContactsHttp(async () => {
        throw new Error('sensitive: fixture-customer-oauth-access')
      })(request),
    ).rejects.toThrow('WAZZUP_LABEL_CONTACT_READ_FAILED')
  })
})
