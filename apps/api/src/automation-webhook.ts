import { lookup } from 'node:dns/promises'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import { isPublicHttpsUrl } from '@aera/domain'
import type { WebhookTransport } from '@aera/db'

type PublicAddress = { address: string; family: number }

/** Deny special-use addresses, including mapped IPv4, IPv6 local/ULA and benchmark networks. */
export function isPublicWebhookIp(address: string): boolean {
  const family = isIP(address)
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number)
    if (a === undefined || b === undefined || c === undefined) return false
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false
    if (a === 100 && b >= 64 && b <= 127) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99))) return false
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false
    if (a === 203 && b === 0 && c === 113) return false
    return true
  }
  if (family === 6) {
    // Only native IPv6 global-unicast is eligible. This intentionally refuses
    // mapped IPv4, link-local fe80::/10, ULA, multicast, NAT64 and 6to4 tunnels.
    const parts = address.toLowerCase().split(':')
    const first = Number.parseInt(parts[0] || '0', 16)
    const second = Number.parseInt(parts[1] || '0', 16)
    if (first < 0x2000 || first > 0x3fff) return false
    if (first === 0x2002) return false // 6to4
    if (first === 0x2001 && (second === 0 || second === 0x0db8)) return false
    return true
  }
  return false
}

/**
 * Use exactly the DNS answer validated below for the TLS connection.
 * A second unpinned fetch(url) would re-resolve the hostname, allowing DNS rebinding.
 * HTTPS preserves SNI/certificate hostname verification for the original URL.
 */
export async function sendPinnedWebhook(
  endpoint: URL,
  pinned: PublicAddress,
  body: string,
  headers: Record<string, string>,
  requestHttps: typeof httpsRequest = httpsRequest,
): Promise<{ status: number }> {
  if (!isPublicWebhookIp(pinned.address) || isIP(pinned.address) !== pinned.family)
    throw new Error('SSRF_BLOCKED')
  return new Promise((resolve, reject) => {
    const options: RequestOptions = {
      method: 'POST',
      headers,
      agent: false,
      rejectUnauthorized: true,
      servername: isIP(endpoint.hostname.replace(/^\[|\]$/g, '')) ? undefined : endpoint.hostname,
      signal: AbortSignal.timeout(5_000),
      lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
    }
    const outgoing = requestHttps(endpoint, options, (response) => {
      // Never follow provider redirects, which may point to an untrusted destination.
      const status = response.statusCode
      response.resume()
      if (status === undefined || (status >= 300 && status < 400))
        reject(new Error('WEBHOOK_REDIRECT_BLOCKED'))
      else resolve({ status })
    })
    outgoing.on('error', reject)
    outgoing.end(body)
  })
}

type Dependencies = {
  resolve?: (host: string) => Promise<PublicAddress[]>
  send?: typeof sendPinnedWebhook
}

/** Restrict HTTPS webhooks to publicly routed addresses, pinned through TLS connect. */
export function createHttpsWebhookTransport(deps: Dependencies = {}): WebhookTransport {
  const resolve = deps.resolve ?? ((host: string) => lookup(host, { all: true, verbatim: true }))
  const send = deps.send ?? sendPinnedWebhook
  return async ({ url, body, headers }) => {
    if (!isPublicHttpsUrl(url)) throw new Error('SSRF_BLOCKED')
    const endpoint = new URL(url)
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password)
      throw new Error('SSRF_BLOCKED')
    const host = endpoint.hostname.replace(/^\[|\]$/g, '')
    const family = isIP(host)
    const addresses = family
      ? [{ address: host, family: family as 4 | 6 }]
      : await resolve(host)
    if (
      addresses.length === 0 ||
      addresses.some((entry) =>
        !isPublicWebhookIp(entry.address) || isIP(entry.address) !== entry.family,
      )
    ) throw new Error('SSRF_BLOCKED')
    return send(endpoint, addresses[0]!, body, headers)
  }
}
