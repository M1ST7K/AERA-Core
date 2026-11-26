import { describe, expect, it, vi } from 'vitest'
import {
  WAZZUP_LABEL_REDIRECT,
  WAZZUP_LABEL_TOKEN,
  wazzupLabelCodeExchange,
} from './wazzup-label-oauth'
import {
  WazzupLabelExchangeError,
  exchangeWazzupLabelTokens,
  type WazzupLabelHttpTransport,
} from './wazzup-label-token-http'

const config = {
  clientId: '00000000-0000-4000-8000-000000000001',
  redirectUri: WAZZUP_LABEL_REDIRECT,
  partnerEmail: 'partner@example.test',
  partnerPassword: 'fixture-secret-never-real',
}
const verifier = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ'
const now = new Date('2026-11-13T10:00:00.000Z')
const request = wazzupLabelCodeExchange(config, 'single-use-code', verifier)
const granted = {
  data: {
    access_token: 'fixture-access',
    refresh_token: 'fixture-refresh',
    token_type: 'Bearer',
    expires_in: 86400,
  },
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

describe('Wazzup Label trusted token HTTP transport', () => {
  it('exchanges only at the fixed host with Basic, timeout, no redirects and bounded JSON', async () => {
    const transport = vi.fn<WazzupLabelHttpTransport>(async () => json(granted))
    expect(await exchangeWazzupLabelTokens(request, now, transport)).toEqual({
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      expiresAt: '2026-11-13T11:00:00.000Z',
    })
    expect(transport).toHaveBeenCalledTimes(1)
    const [url, init] = transport.mock.calls[0]!
    expect(url).toBe(WAZZUP_LABEL_TOKEN)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('error')
    expect(init.cache).toBe('no-store')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.body).toBe(request.body)
    expect(init.headers).toEqual(request.headers)
  })

  it('rejects any caller-supplied token endpoint without making a network call', async () => {
    const transport = vi.fn<WazzupLabelHttpTransport>(async () => json(granted))
    const forged = {
      ...request,
      url: 'https://attacker.example/token',
    } as unknown as typeof request
    await expect(exchangeWazzupLabelTokens(forged, now, transport)).rejects.toBeInstanceOf(
      WazzupLabelExchangeError,
    )
    expect(transport).not.toHaveBeenCalled()
  })

  it('redacts HTTP errors, token-bearing vendor payloads and invalid token grants', async () => {
    for (const response of [
      json({ data: { access_token: 'SENSITIVE-VENDOR-ERROR' } }, 401),
      json({ data: { access_token: 'SENSITIVE-PARTIAL-TOKEN' } }),
      new Response('SENSITIVE-PROXY-RESPONSE', { status: 502 }),
      new Response('redirect', { status: 302, headers: { location: 'https://attacker.example/' } }),
    ]) {
      const transport: WazzupLabelHttpTransport = async () => response
      await expect(exchangeWazzupLabelTokens(request, now, transport)).rejects.toThrow(
        'WAZZUP_LABEL_TOKEN_EXCHANGE_FAILED',
      )
    }
  })

  it('refuses oversized declared and streamed payloads and non-JSON data', async () => {
    const responses = [
      new Response('{}', {
        headers: { 'content-type': 'application/json', 'content-length': '20000' },
      }),
      new Response('x'.repeat(20_000), {
        headers: { 'content-type': 'application/json' },
      }),
      new Response(JSON.stringify(granted), {
        headers: { 'content-type': 'text/plain' },
      }),
    ]
    for (const response of responses) {
      await expect(exchangeWazzupLabelTokens(request, now, async () => response)).rejects.toThrow(
        'WAZZUP_LABEL_TOKEN_EXCHANGE_FAILED',
      )
    }
  })

  it('accepts successful Wazzup JSON grants over 201 and structured JSON media types', async () => {
    const response = new Response(
      JSON.stringify({
        data: { ...granted.data, token_type: 'bearer', expires_in: '86400' },
      }),
      { status: 201, headers: { 'content-type': 'application/vnd.wazzup+json' } },
    )
    expect(await exchangeWazzupLabelTokens(request, now, async () => response)).toEqual({
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      expiresAt: '2026-11-13T11:00:00.000Z',
    })
  })

  it('distinguishes unexpected HTTP, invalid MIME/JSON/grant and oversized response', async () => {
    const cases = [
      [
        new Response('redirect', { status: 302, headers: { location: 'https://unknown.example' } }),
        'unexpected_status',
      ],
      [
        new Response(JSON.stringify(granted), { headers: { 'content-type': 'text/plain' } }),
        'invalid_media_type',
      ],
      [new Response('{', { headers: { 'content-type': 'application/json' } }), 'invalid_json'],
      [
        json({ data: { refresh_token: 'SENSITIVE-SAMPLE', token_type: 'bearer' } }),
        'invalid_grant',
      ],
      [
        new Response('{}', {
          headers: { 'content-type': 'application/json', 'content-length': '50000' },
        }),
        'response_too_large',
      ],
      [
        new Response('x'.repeat(40_000), { headers: { 'content-type': 'application/json' } }),
        'response_too_large',
      ],
    ] as const
    for (const [response, reason] of cases) {
      await expect(
        exchangeWazzupLabelTokens(request, now, async () => response),
      ).rejects.toMatchObject({
        name: 'WazzupLabelExchangeError',
        message: 'WAZZUP_LABEL_TOKEN_EXCHANGE_FAILED',
        reason,
      })
    }
  })

  it('does not leak arbitrary fetch failures into the error', async () => {
    const transport: WazzupLabelHttpTransport = async () => {
      throw new Error('Sensitive HTTP error: fixture-access')
    }
    await expect(exchangeWazzupLabelTokens(request, now, transport)).rejects.toThrow(
      'WAZZUP_LABEL_TOKEN_EXCHANGE_FAILED',
    )
  })
  it('classifies HTTP rejection without exposing upstream error bodies or token data', async () => {
    const cases = [
      [400, 'authorization_rejected'],
      [401, 'partner_access'],
      [403, 'partner_access'],
      [422, 'authorization_rejected'],
      [429, 'rate_limited'],
      [503, 'upstream_unavailable'],
    ] as const
    for (const [status, reason] of cases) {
      const transport: WazzupLabelHttpTransport = async () =>
        json({ error: { code: 'UNTRUSTED', token: 'SENSITIVE-EXAMPLE' } }, status)
      await expect(exchangeWazzupLabelTokens(request, now, transport)).rejects.toMatchObject({
        name: 'WazzupLabelExchangeError',
        reason,
        message: 'WAZZUP_LABEL_TOKEN_EXCHANGE_FAILED',
      })
    }
    await expect(
      exchangeWazzupLabelTokens(
        request,
        now,
        async () =>
          new Response('not JSON', { status: 200, headers: { 'content-type': 'text/plain' } }),
      ),
    ).rejects.toMatchObject({ reason: 'invalid_media_type' })
    await expect(
      exchangeWazzupLabelTokens(request, now, async () => {
        throw new Error('TOKEN_SENSITIVE_NETWORK_DETAILS')
      }),
    ).rejects.toMatchObject({ reason: 'network' })
  })
})
