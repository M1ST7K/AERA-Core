import { describe, expect, it, vi } from 'vitest'
import {
  WAZZUP_LABEL_CONTACTS_URL,
  wazzupLabelReadOnlyProbe,
  type WazzupReadTransport,
} from './wazzup-label-first-read'

describe('Wazzup Label customer Bearer read â NO White Label API', () => {
  it('queries only the documented fixed customer contacts endpoint without returning PII', async () => {
    const transport = vi.fn<WazzupReadTransport>(async ({ url, headers }) => {
      expect(url).toBe(WAZZUP_LABEL_CONTACTS_URL)
      expect(headers.authorization).toBe('Bearer fixture-customer-grant')
      expect(headers.accept).toBe('application/json')
      return {
        status: 200,
        body: {
          data: [{ id: 'contact-123', name: 'PII-NEVER-RETURN', contact_data: ['private'] }],
          meta: { timestamp: 1794560000 },
        },
      }
    })

    expect(await wazzupLabelReadOnlyProbe('fixture-customer-grant', transport)).toEqual({
      contactsSampled: 1,
      accountIdentityVerified: false,
      initialSyncVerified: false,
    })
    expect(transport).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(transport.mock.results[0]?.value)).not.toContain('partner-secret')
  })

  it('an empty new customer account is not a verified identity or completed sync', async () => {
    const transport = vi.fn<WazzupReadTransport>(async () => ({
      status: 200,
      body: { data: [] },
    }))
    expect(await wazzupLabelReadOnlyProbe('fixture-token', transport)).toEqual({
      contactsSampled: 0,
      accountIdentityVerified: false,
      initialSyncVerified: false,
    })
    expect(transport).toHaveBeenCalledTimes(1)
  })

  it('fails closed on missing or malicious contact identifiers and oversized pages', async () => {
    const invalid = [
      { data: {} },
      {},
      { data: [{ name: 'no-id' }] },
      { data: [{ id: '' }] },
      { data: [{ id: 'x'.repeat(257) }] },
      { data: [null] },
      { data: [{ id: 'first' }, { id: 'second' }] },
    ]
    for (const body of invalid) {
      await expect(
        wazzupLabelReadOnlyProbe('token', async () => ({
          status: 200,
          body,
        })),
      ).rejects.toThrow('WAZZUP_RESPONSE_INVALID')
    }
  })

  it('redacts provider response bodies and denies invalid credentials', async () => {
    for (const [status, code] of [
      [401, 'WAZZUP_AUTH_REJECTED'],
      [403, 'WAZZUP_SCOPE_DENIED'],
      [429, 'WAZZUP_READ_FAILED'],
      [500, 'WAZZUP_READ_FAILED'],
    ] as const) {
      await expect(
        wazzupLabelReadOnlyProbe('token', async () => ({
          status,
          body: { error: 'private-vendor-credential' },
        })),
      ).rejects.toThrow(code)
    }
    const noNetwork = vi.fn<WazzupReadTransport>(async () => ({
      status: 200,
      body: { data: [] },
    }))
    await expect(wazzupLabelReadOnlyProbe('bad\ntoken', noNetwork)).rejects.toThrow(
      'WAZZUP_AUTH_REJECTED',
    )
    expect(noNetwork).not.toHaveBeenCalled()
    await expect(
      wazzupLabelReadOnlyProbe('token', async () => {
        throw new Error('private-network-details')
      }),
    ).rejects.toThrow('WAZZUP_READ_FAILED')
  })
})
