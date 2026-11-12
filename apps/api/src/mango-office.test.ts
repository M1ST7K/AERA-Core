import { describe, expect, it, vi } from 'vitest'
import {
  MANGO_BALANCE_ENDPOINT,
  MangoOfficeError,
  downloadMangoRecording,
  mangoRecordingRef,
  mangoSign,
  parseMangoNotification,
  parseMangoRecordAdded,
  parseMangoRecordingRef,
  probeMangoCredentials,
} from './mango-office'

const credentials = { apiKey: 'api-key', apiSalt: 'api-salt' }

describe('MANGO OFFICE call-analysis adapter', () => {
  it('verifies the documented Realtime envelope and parses record/added', () => {
    const json = JSON.stringify({
      entry_id: 'NTAwOTQxMTAyMg==',
      product_id: 300022532,
      user_id: 300049012,
      timestamp: 1578664187,
      recording_id: 'MToxMDAwNjA4NTo1MDA5NDExMDIyOjE=',
    })
    const body = new URLSearchParams({
      vpbx_api_key: credentials.apiKey,
      sign: mangoSign(credentials.apiKey, json, credentials.apiSalt),
      json,
    }).toString()
    expect(parseMangoRecordAdded(body, credentials)).toEqual({
      entryId: 'NTAwOTQxMTAyMg==',
      productId: 300022532,
      userId: 300049012,
      timestamp: 1578664187,
      recordingId: 'MToxMDAwNjA4NTo1MDA5NDExMDIyOjE=',
    })
  })

  it('rejects a forged event before parsing provider data', () => {
    const body = new URLSearchParams({
      vpbx_api_key: credentials.apiKey,
      sign: '0'.repeat(64),
      json: JSON.stringify({ entry_id: 'e', user_id: 1, recording_id: 'r' }),
    }).toString()
    expect(() => parseMangoRecordAdded(body, credentials)).toThrowError(
      new MangoOfficeError('MANGO_WEBHOOK_SIGNATURE_INVALID'),
    )
  })

  it('persists only a tenant-bound opaque recording reference, never credentials', () => {
    const ref = mangoRecordingRef('ws_1', 'conn_mango', 'recording:1')
    expect(ref).not.toContain(credentials.apiKey)
    expect(ref).not.toContain(credentials.apiSalt)
    expect(parseMangoRecordingRef(ref)).toEqual({
      workspaceId: 'ws_1',
      connectionId: 'conn_mango',
      recordingId: 'recording:1',
    })
  })

  it('probes credentials with the signed read-only account balance method', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      expect(String(input)).toBe(MANGO_BALANCE_ENDPOINT)
      expect(init?.method).toBe('POST')
      const form = new URLSearchParams(String(init?.body ?? ''))
      const json = form.get('json') ?? ''
      expect(json).toBe('{}')
      expect(form.get('vpbx_api_key')).toBe(credentials.apiKey)
      expect(form.get('sign')).toBe(mangoSign(credentials.apiKey, json, credentials.apiSalt))
      return new Response('{"balance":0}', { status: 200 })
    })
    await expect(probeMangoCredentials(credentials, fetcher)).resolves.toBeUndefined()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('fails the credentials probe on provider authentication errors', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 401 }))
    await expect(probeMangoCredentials(credentials, fetcher)).rejects.toMatchObject({
      code: 'MANGO_PROBE_HTTP_401',
    })
  })

  it('signs the POST download, accepts only the fixed MANGO file host and returns audio', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4])
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_input, init) => {
        const form = new URLSearchParams(String(init?.body ?? ''))
        const json = form.get('json') ?? ''
        expect(form.get('vpbx_api_key')).toBe(credentials.apiKey)
        expect(form.get('sign')).toBe(mangoSign(credentials.apiKey, json, credentials.apiSalt))
        expect(JSON.parse(json)).toEqual({ recording_id: 'rec-1', action: 'download' })
        return new Response(null, {
          status: 302,
          headers: { location: 'https://files.mango-office.ru/one-time-file' },
        })
      })
      .mockImplementationOnce(
        async () =>
          new Response(bytes, {
            status: 200,
            headers: { 'content-type': 'audio/mpeg', 'content-length': String(bytes.length) },
          }),
      )
    const result = await downloadMangoRecording(credentials, 'rec-1', fetcher)
    expect(result.bytes).toEqual(bytes)
    expect(result.contentType).toBe('audio/mpeg')
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('blocks a provider redirect to any non-MANGO file host', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/recording' },
      }),
    )
    await expect(downloadMangoRecording(credentials, 'rec-1', fetcher)).rejects.toMatchObject({
      code: 'MANGO_DOWNLOAD_REDIRECT_BLOCKED',
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

function signed(event: Record<string, unknown>) {
  const json = JSON.stringify(event)
  return new URLSearchParams({
    vpbx_api_key: credentials.apiKey,
    sign: mangoSign(credentials.apiKey, json, credentials.apiSalt),
    json,
  }).toString()
}

describe('MANGO OFFICE summary (call finished)', () => {
  const summary = {
    entry_id: 'MjYzNjk0Mjg0Nw==',
    call_direction: 1,
    from: { number: '79123456789' },
    to: { extension: '101', number: 'sip:manager@vpbx.mangosip.ru', line_number: '74951234567' },
    create_time: 1793872800,
    forward_time: 1793872801,
    talk_time: 1793872810,
    end_time: 1793872900,
    entry_result: 1,
    disconnect_reason: 1110,
  }

  it('turns an inbound answered call into a call-log entry with the caller number', () => {
    expect(parseMangoNotification(signed(summary), credentials, '/events/summary')).toEqual({
      kind: 'summary',
      event: {
        entryId: 'MjYzNjk0Mjg0Nw==',
        direction: 'inbound',
        outcome: 'answered',
        externalNumber: '79123456789',
        occurredAt: new Date(1793872800 * 1000).toISOString(),
        durationSeconds: 90,
      },
    })
  })

  it('marks an unanswered inbound call as missed and uses the callee for outbound calls', () => {
    const missed = { ...summary, talk_time: 0, entry_result: 0 }
    expect(parseMangoNotification(signed(missed), credentials, 'events/summary')).toMatchObject({
      kind: 'summary',
      event: { outcome: 'missed', durationSeconds: null },
    })
    const outbound = { ...summary, call_direction: 2, to: { number: '79990001122' } }
    expect(parseMangoNotification(signed(outbound), credentials, '')).toMatchObject({
      kind: 'summary',
      event: { direction: 'outbound', externalNumber: '79990001122' },
    })
  })

  it('ignores internal calls and unsupported notification types, and still checks the sign', () => {
    expect(
      parseMangoNotification(
        signed({ ...summary, call_direction: 0 }),
        credentials,
        '/events/summary',
      ),
    ).toEqual({ kind: 'ignored', reason: 'internal_or_unknown_direction' })
    expect(parseMangoNotification(signed({ entry_id: 'x' }), credentials, '/events/call')).toEqual({
      kind: 'ignored',
      reason: 'incomplete_call',
    })
    expect(parseMangoNotification(signed({ entry_id: 'x' }), credentials, '/events/dtmf')).toEqual({
      kind: 'ignored',
      reason: 'unsupported:events/dtmf',
    })
    expect(
      parseMangoNotification(
        signed({
          entry_id: 'x',
          call_id: 'c',
          call_state: 'Appeared',
          from: { extension: '101' },
          to: { extension: '102' },
        }),
        credentials,
        '/events/call',
      ),
    ).toEqual({ kind: 'ignored', reason: 'internal_call' })
    const forged = signed(summary).replace(/sign=[a-f0-9]+/, `sign=${'0'.repeat(64)}`)
    expect(() => parseMangoNotification(forged, credentials, '/events/summary')).toThrow(
      MangoOfficeError,
    )
  })
})
