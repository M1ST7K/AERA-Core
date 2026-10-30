import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RestHttpError, safeGetBytes } from './http'

let server: Server
let base: string
let policy: { allowlist: string[] }
const audio = Buffer.from('ID3-fake-audio')

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/rec.mp3') {
      res.writeHead(200, { 'content-type': 'audio/mpeg; charset=binary' })
      res.end(audio)
    } else if (req.url === '/redirect') {
      res.writeHead(302, { location: '/rec.mp3' })
      res.end()
    } else if (req.url === '/loop') {
      res.writeHead(302, { location: '/loop' })
      res.end()
    } else if (req.url === '/big') {
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'content-length': String(30 * 1024 * 1024),
      })
      res.end()
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  base = `http://127.0.0.1:${port}`
  policy = { allowlist: [`127.0.0.1:${port}`] }
})

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve))
})

describe('safeGetBytes', () => {
  it('downloads a file and follows a redirect', async () => {
    const direct = await safeGetBytes({ url: new URL(`${base}/rec.mp3`), policy, timeoutMs: 5000 })
    expect(direct).toEqual({
      status: 200,
      contentType: 'audio/mpeg',
      bytes: audio,
      url: new URL(`${base}/rec.mp3`),
    })
    const moved = await safeGetBytes({ url: new URL(`${base}/redirect`), policy, timeoutMs: 5000 })
    expect(moved.bytes).toEqual(audio)
    // The final address, not the link, names the file.
    expect(moved.url.pathname).not.toBe('/redirect')
  })

  it('refuses private addresses, redirect loops and oversized files', async () => {
    await expect(
      safeGetBytes({ url: new URL(`${base}/rec.mp3`), policy: { allowlist: [] }, timeoutMs: 5000 }),
    ).rejects.toMatchObject({ failure: 'EGRESS_BLOCKED' })
    await expect(
      safeGetBytes({ url: new URL(`${base}/loop`), policy, timeoutMs: 5000 }),
    ).rejects.toMatchObject({ failure: 'REDIRECT_BLOCKED' })
    await expect(
      safeGetBytes({ url: new URL(`${base}/big`), policy, timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(RestHttpError)
    await expect(
      safeGetBytes({
        url: new URL('https://user:pass@example.com/rec.mp3'),
        policy,
        timeoutMs: 5000,
      }),
    ).rejects.toMatchObject({ failure: 'EGRESS_BLOCKED' })
  })
})
