import { describe, expect, it } from 'vitest'
import {
  WAZZUP_LABEL_CHANNELS_URL,
  WAZZUP_LABEL_CONTACTS_URL,
  wazzupLabelReadOnlyProbe,
  type WazzupReadTransport,
} from './wazzup-label-first-read'

describe('Wazzup Label read-only probe (not tenant identity or initial sync)', () => {
  it('probes two fixed official endpoints without returning PII or claiming a connection', async () => {
    const seen: string[] = []
    const transport: WazzupReadTransport = async ({ url, headers }) => {
      seen.push(url)
      expect(headers.authorization).toBe('Bearer fixture-token')
      return url === WAZZUP_LABEL_CHANNELS_URL
        ? { status: 200, body: { data: [{ channel_id: 'channel-123', transport: 'whatsapp' }] } }
        : { status: 200, body: { data: [{ id: 'contact-123', name: 'do-not-return-PII' }] } }
    }
    expect(await wazzupLabelReadOnlyProbe('fixture-token', transport)).toEqual({
      channelsSeen: 1,
      contactsSampled: 1,
      accountIdentityVerified: false,
      initialSyncVerified: false,
    })
    expect(seen).toEqual([WAZZUP_LABEL_CHANNELS_URL, WAZZUP_LABEL_CONTACTS_URL])
  })

  it('does not treat an empty account as proof of import or verified tenant identity', async () => {
    expect(await wazzupLabelReadOnlyProbe('fixture-token', async () =>
      ({ status: 200, body: { data: [] } }))).toEqual({
        channelsSeen: 0,
        contactsSampled: 0,
        accountIdentityVerified: false,
        initialSyncVerified: false,
      })
  })

  it('rejects bad authentication, provider status, malformed data, and arbitrary network failures', async () => {
    const fail = async (status: number, body: unknown) =>
      wazzupLabelReadOnlyProbe('fixture-token', async () => ({ status, body }))
    await expect(fail(401, null)).rejects.toThrow('WAZZUP_AUTH_REJECTED')
    await expect(fail(403, null)).rejects.toThrow('WAZZUP_SCOPE_DENIED')
    await expect(fail(500, { error: 'private-provider-details' })).rejects.toThrow('WAZZUP_READ_FAILED')
    await expect(fail(200, { data: {} })).rejects.toThrow('WAZZUP_RESPONSE_INVALID')
    await expect(fail(200, { data: [{ unexpected: 'shape' }] })).rejects.toThrow('WAZZUP_RESPONSE_INVALID')
    await expect(wazzupLabelReadOnlyProbe('bad\ntoken', async () =>
      ({ status: 200, body: { data: [] } }))).rejects.toThrow('WAZZUP_AUTH_REJECTED')
    await expect(wazzupLabelReadOnlyProbe('fixture-token', async () => {
      throw new Error('external secret')
    })).rejects.toThrow('WAZZUP_READ_FAILED')
  })
})
