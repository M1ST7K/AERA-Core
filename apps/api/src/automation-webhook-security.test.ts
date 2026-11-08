import { EventEmitter } from 'node:events'
import { type ClientRequest, type IncomingMessage } from 'node:http'
import { type RequestOptions, request as httpsRequest } from 'node:https'
import { describe, expect, it } from 'vitest'
import {
  createHttpsWebhookTransport,
  isPublicWebhookIp,
  sendPinnedWebhook,
} from './automation-webhook'

describe('automation webhook outbound SSRF boundary', () => {
  it('rejects special-use IPv4, IPv4-mapped IPv6, ULA, local and tunnel networks', () => {
    for (const address of [
      '127.0.0.1', '10.2.3.4', '172.17.0.5', '192.168.1.1',
      '0.0.0.0', '100.64.0.5', '169.254.169.254',
      '192.0.0.9', '198.18.0.1', '198.51.100.2', '203.0.113.5',
      '224.0.0.1', '239.255.255.250', '255.255.255.255',
      '::1', '::', '::ffff:127.0.0.1', 'fe90::1', 'febf::1',
      'fc00::1', 'fd00::1', '2002::1', '2001:db8::1', '2001::1',
    ]) {
      expect(isPublicWebhookIp(address), address).toBe(false)
    }
    for (const address of ['8.8.8.8', '1.1.1.1', '9.9.9.9', '2001:4860:4860::8888', '2606:4700:4700::1111']) {
      expect(isPublicWebhookIp(address), address).toBe(true)
    }
  })

  it('refuses an entire DNS answer if any record is private, without posting', async () => {
    let posts = 0
    const transport = createHttpsWebhookTransport({
      resolve: async () => [
        { address: '1.1.1.1', family: 4 },
        { address: '10.0.0.2', family: 4 },
      ],
      send: async () => { posts++; return { status: 204 } },
    })
    await expect(transport({ url: 'https://hooks.example.com/action', body: '{}', headers: {} })).rejects.toThrow('SSRF_BLOCKED')
    expect(posts).toBe(0)
  })

  it('rejects canonicalized shorthand IPv4 host before egress', async () => {
    let posts = 0
    const transport = createHttpsWebhookTransport({
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      send: async () => { posts++; return { status: 204 } },
    })
    await expect(transport({ url: 'https://127.1/a', body: '{}', headers: {} })).rejects.toThrow('SSRF_BLOCKED')
    expect(posts).toBe(0)
  })

  it('recognizes a bracketed public IPv6 literal without repeating DNS lookup', async () => {
    let address: string | null = null
    let resolves = 0
    const transport = createHttpsWebhookTransport({
      resolve: async () => { resolves++; return [] },
      send: async (_url, pinned) => { address = pinned.address; return { status: 204 } },
    })
    await expect(transport({
      url: 'https://[2606:4700:4700::1111]/callback', body: '{}', headers: {},
    })).resolves.toEqual({ status: 204 })
    expect(address).toBe('2606:4700:4700::1111')
    expect(resolves).toBe(0)
  })

  it('uses the vetted IP in the actual HTTPS socket lookup, preserving hostname and TLS', async () => {
    const seen: { url: URL | null; options: RequestOptions | null; body: string | null } = {
      url: null, options: null, body: null,
    }

    const mockHttps = ((url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      seen.url = url
      seen.options = options
      const outgoing = new EventEmitter() as ClientRequest
      outgoing.end = ((body: string) => {
        seen.body = body
        queueMicrotask(() => callback({ statusCode: 204, resume: () => undefined } as unknown as IncomingMessage))
        return outgoing
      }) as ClientRequest['end']
      return outgoing
    }) as unknown as typeof httpsRequest

    await expect(
      sendPinnedWebhook(
        new URL('https://hooks.example.com/path'), { address: '8.8.8.8', family: 4 },
        '{"test":true}', { 'content-type': 'application/json' }, mockHttps,
      ),
    ).resolves.toEqual({ status: 204 })
    expect(seen.url?.hostname).toBe('hooks.example.com')
    expect(seen.options?.method).toBe('POST')
    expect(seen.options?.agent).toBe(false)
    expect(seen.options?.rejectUnauthorized).toBe(true)
    expect(seen.options?.servername).toBe('hooks.example.com')
    expect(seen.body).toBe('{"test":true}')
    const pinnedLookup = seen.options?.lookup
    expect(pinnedLookup).toBeTypeOf('function')
    if (!pinnedLookup) throw new Error('missing pinned lookup callback')
    const address = await new Promise<{ address: string; family: number }>((resolve, reject) => {
      pinnedLookup('hooks.example.com', {}, (error, resolved, family) => {
        if (error) return reject(error)
        if (typeof resolved !== 'string') return reject(new Error('bad lookup result'))
        if (typeof family !== 'number') return reject(new Error('missing IP family'))
        resolve({ address: resolved, family })
      })
    })
    expect(address).toEqual({ address: '8.8.8.8', family: 4 })
  })

  it('does not follow a redirect to a potentially private destination', async () => {
    const mockHttps = ((_url: URL, _options: RequestOptions, callback: (response: IncomingMessage) => void) => {
      const outgoing = new EventEmitter() as ClientRequest
      outgoing.end = (() => {
        queueMicrotask(() => callback({ statusCode: 302, resume: () => undefined } as unknown as IncomingMessage))
        return outgoing
      }) as ClientRequest['end']
      return outgoing
    }) as unknown as typeof httpsRequest
    await expect(
      sendPinnedWebhook(new URL('https://hooks.example.com/redirect'), { address: '8.8.8.8', family: 4 }, '{}', {}, mockHttps),
    ).rejects.toThrow('WEBHOOK_REDIRECT_BLOCKED')
  })
})
