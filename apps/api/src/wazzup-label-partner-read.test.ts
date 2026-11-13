import { describe, expect, it } from 'vitest'
import {
  WazzupIdentityHttpError,
  wazzupLabelIdentifyAccount,
  type WazzupIdentityHttp,
} from './wazzup-label-partner-read'
import { WAZZUP_LABEL_REDIRECT } from './wazzup-label-oauth'

const config = {
  clientId: '00000000-0000-4000-8000-000000000001',
  redirectUri: WAZZUP_LABEL_REDIRECT,
  partnerEmail: 'partner@example.test',
  partnerPassword: 'fixture-secret',
}
const customerChannel = '5a3a14e2-2ea3-4fdd-953e-caf12609fb01'
const token = 'fixture-token'
const json = (v: unknown) =>
  new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } })

function fakePartner(
  pages: readonly unknown[][],
  channels: unknown = { data: [{ channel_id: customerChannel }] },
) {
  const requests: Array<{
    url: string
    headers: Headers
    method: string
    redirect: RequestRedirect
  }> = []
  const transport: WazzupIdentityHttp = async (url, init) => {
    const uri = new URL(url)
    const headers = new Headers(init.headers)
    requests.push({
      url,
      headers,
      method: init.method ?? '',
      redirect: init.redirect ?? 'follow',
    })
    if (uri.pathname === '/v2/channels') {
      if (headers.get('authorization') !== 'Bearer ' + token) throw new Error('bad bearer')
      return json(channels)
    }
    if (
      uri.pathname !== '/v2/accounts' ||
      headers.get('authorization') !==
        'Basic ' +
          Buffer.from(config.partnerEmail + ':' + config.partnerPassword).toString('base64') ||
      uri.searchParams.get('expand') !== 'channels' ||
      uri.searchParams.get('limit') !== '50'
    )
      throw new Error('bad partner request')
    const offset = Number(uri.searchParams.get('offset') ?? 'NaN')
    return json({ data: pages[offset / 50] ?? [] })
  }
  return { transport, requests }
}

describe('Wazzup Label account identity HTTP proof', () => {
  it('matches a customer channel to the exactly identified partner account', async () => {
    const { transport, requests } = fakePartner([
      [{ id: 12345678, channels: [{ id: customerChannel }] }],
    ])
    expect(await wazzupLabelIdentifyAccount(config, token, transport)).toBe('12345678')
    expect(requests).toHaveLength(2)
    expect(requests.every((v) => v.method === 'GET' && v.redirect === 'error')).toBe(true)
    expect(requests.every((v) => new URL(v.url).origin === 'https://tech.wazzup24.com')).toBe(true)
    expect(requests[0]?.url).toBe('https://tech.wazzup24.com/v2/channels')
    expect(requests[1]?.url).toContain('offset=0')
    expect(requests.every((v) => !v.url.includes(config.partnerPassword))).toBe(true)
  })

  it('does not accept a full page as proof of account-list exhaustion', async () => {
    const firstPage = Array.from({ length: 50 }, (_, i) => ({
      id: 10000000 + i,
      channels: [{ id: i === 49 ? customerChannel : 'unused-channel-' + i }],
    }))
    const { transport, requests } = fakePartner([firstPage, []])
    expect(await wazzupLabelIdentifyAccount(config, token, transport)).toBe('10000049')
    expect(requests).toHaveLength(3)
    expect(requests[2]?.url).toContain('offset=50')
  })

  it('rejects empty new accounts, unknown channels and ambiguous ownership', async () => {
    const cases = [
      fakePartner([[{ id: 12345678, channels: [] }]], { data: [] }),
      fakePartner([[{ id: 12345678, channels: [{ id: 'another-channel' }] }]]),
      fakePartner([
        [
          { id: 12345678, channels: [{ id: customerChannel }] },
          { id: 87654321, channels: [{ id: customerChannel }] },
        ],
      ]),
    ]
    for (const { transport } of cases)
      await expect(wazzupLabelIdentifyAccount(config, token, transport)).rejects.toBeInstanceOf(
        WazzupIdentityHttpError,
      )
  })

  it('rejects responses that exceed the page count or byte budget', async () => {
    const tooMany: WazzupIdentityHttp = async (url) =>
      url.includes('/channels')
        ? json({ data: [{ channel_id: customerChannel }] })
        : json({ data: Array.from({ length: 51 }, (_, i) => ({ id: 10000000 + i, channels: [] })) })
    await expect(wazzupLabelIdentifyAccount(config, token, tooMany)).rejects.toThrow(
      'WAZZUP_LABEL_IDENTITY_UNVERIFIED',
    )

    const tooLarge: WazzupIdentityHttp = async () =>
      new Response('x'.repeat(270_000), { headers: { 'content-type': 'application/json' } })
    await expect(wazzupLabelIdentifyAccount(config, token, tooLarge)).rejects.toThrow(
      'WAZZUP_LABEL_IDENTITY_UNVERIFIED',
    )
  })

  it('does not leak provider errors or credential fragments', async () => {
    const transport: WazzupIdentityHttp = async () => {
      throw new Error('fixture-secret leaked by upstream')
    }
    await expect(wazzupLabelIdentifyAccount(config, token, transport)).rejects.toThrow(
      'WAZZUP_LABEL_IDENTITY_UNVERIFIED',
    )
    await expect(wazzupLabelIdentifyAccount(config, token, transport)).rejects.not.toThrow(
      'fixture-secret',
    )
  })
})
