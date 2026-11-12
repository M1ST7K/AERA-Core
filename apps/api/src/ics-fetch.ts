import { lookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { isPublicWebhookIp } from './automation-webhook'

/** Reads an outside calendar's iCal address. Public HTTPS hosts only, DNS pinned, small and fast. */
export type IcsFetcher = (url: string) => Promise<string>

const MAX_BYTES = 4 * 1024 * 1024
const MAX_REDIRECTS = 3

export class IcsFetchError extends Error {
  constructor(readonly code: 'URL' | 'BLOCKED' | 'HTTP' | 'TOO_LARGE' | 'NOT_ICS' | 'NETWORK') {
    super(`ICS_${code}`)
  }
}

/** webcal:// is what Apple and Outlook hand out; it is the same address over HTTPS. */
export function normalizeIcsUrl(raw: string): string | null {
  const value = raw.trim().replace(/^webcals?:\/\//i, 'https://')
  if (value.length > 2000) return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
    return url.toString()
  } catch {
    return null
  }
}

type Resolve = (host: string) => Promise<Array<{ address: string; family: number }>>

export function createIcsFetcher(
  deps: { resolve?: Resolve; request?: typeof httpsRequest } = {},
): IcsFetcher {
  const resolve: Resolve = deps.resolve ?? ((host) => lookup(host, { all: true, verbatim: true }))
  const request = deps.request ?? httpsRequest
  const once = async (target: URL): Promise<{ redirect: string } | { body: string }> => {
    const host = target.hostname.replace(/^\[|\]$/g, '')
    const family = isIP(host)
    const addresses = family ? [{ address: host, family }] : await resolve(host).catch(() => [])
    if (
      addresses.length === 0 ||
      addresses.some(
        (entry) => !isPublicWebhookIp(entry.address) || isIP(entry.address) !== entry.family,
      )
    )
      throw new IcsFetchError('BLOCKED')
    const pinned = addresses[0]!
    return new Promise((resolvePromise, reject) => {
      const outgoing = request(
        target,
        {
          method: 'GET',
          agent: false,
          rejectUnauthorized: true,
          servername: family ? undefined : host,
          headers: { accept: 'text/calendar, */*;q=0.5', 'user-agent': 'AeraCalendar/1.0' },
          signal: AbortSignal.timeout(15_000),
          lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
        },
        (response) => {
          const status = response.statusCode ?? 0
          if (status >= 300 && status < 400 && response.headers.location) {
            response.resume()
            resolvePromise({ redirect: new URL(response.headers.location, target).toString() })
            return
          }
          if (status !== 200) {
            response.resume()
            reject(new IcsFetchError('HTTP'))
            return
          }
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BYTES) {
              response.destroy()
              reject(new IcsFetchError('TOO_LARGE'))
              return
            }
            chunks.push(chunk)
          })
          response.on('end', () => resolvePromise({ body: Buffer.concat(chunks).toString('utf8') }))
          response.on('error', () => reject(new IcsFetchError('NETWORK')))
        },
      )
      outgoing.on('error', (error) =>
        reject(error instanceof IcsFetchError ? error : new IcsFetchError('NETWORK')),
      )
      outgoing.end()
    })
  }
  return async (raw) => {
    let url = normalizeIcsUrl(raw)
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!url) throw new IcsFetchError('URL')
      const result = await once(new URL(url))
      if ('body' in result) {
        if (!result.body.includes('BEGIN:VCALENDAR')) throw new IcsFetchError('NOT_ICS')
        return result.body
      }
      url = normalizeIcsUrl(result.redirect)
    }
    throw new IcsFetchError('HTTP')
  }
}
