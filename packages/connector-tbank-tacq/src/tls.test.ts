import { EventEmitter } from 'node:events'
import { X509Certificate } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Seen = { url: string; ca: readonly string[]; method: string }
const seen: Seen[] = []
let reply = '{}'

// Stand-in for node:https: records the per-request CA list and answers with `reply`.
vi.mock('node:https', () => ({
  request: (
    target: URL,
    options: { ca: string[]; method: string },
    onResponse: (
      res: EventEmitter & { statusCode: number; headers: Record<string, string> },
    ) => void,
  ) => {
    seen.push({ url: target.href, ca: options.ca, method: options.method })
    const req = Object.assign(new EventEmitter(), {
      destroy: (error: Error) => req.emit('error', error),
      end: () => {
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
        })
        onResponse(res)
        res.emit('data', Buffer.from(reply))
        res.emit('end')
      },
    })
    return req
  },
}))

const { createTBankTlsTransport, RUSSIAN_TRUSTED_ROOT_CA_PEM, TBANK_CA_BUNDLE } =
  await import('./tls')
const { TBankTacqReader } = await import('./reader')

beforeEach(() => {
  seen.length = 0
})

describe('scoped T-Bank TLS trust', () => {
  it('pins the published Russian Trusted Root CA next to the bundled roots', () => {
    const cert = new X509Certificate(RUSSIAN_TRUSTED_ROOT_CA_PEM)
    expect(cert.subject).toContain('CN=Russian Trusted Root CA')
    expect(cert.fingerprint256).toBe(
      'D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31',
    )
    expect(TBANK_CA_BUNDLE).toContain(RUSSIAN_TRUSTED_ROOT_CA_PEM)
    expect(TBANK_CA_BUNDLE.length).toBeGreaterThan(100)
  })

  it('hands the Russian root to each request without NODE_EXTRA_CA_CERTS', async () => {
    reply = JSON.stringify({ terminals: [{ key: 'TERM1' }], last: true })
    // The reader's default transport, no injected fetch.
    const terminals = await new TBankTacqReader('token').listTerminals()
    expect(terminals).toEqual([{ key: 'TERM1', id: null }])
    expect(seen).toHaveLength(1)
    expect(seen[0]?.url.startsWith('https://business.tbank.ru/openapi/')).toBe(true)
    expect(seen[0]?.method).toBe('GET')
    expect(seen[0]?.ca).toContain(RUSSIAN_TRUSTED_ROOT_CA_PEM)
  })

  it('keeps the pinned origin and HTTPS', async () => {
    const transport = createTBankTlsTransport({ origin: 'https://business.tbank.ru' })
    await expect(transport('https://evil.example/openapi', { method: 'GET' })).rejects.toThrow(
      'pinned',
    )
    await expect(transport('http://business.tbank.ru/openapi', { method: 'GET' })).rejects.toThrow(
      'HTTPS',
    )
    expect(seen).toHaveLength(0)
  })
})
