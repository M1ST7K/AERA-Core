import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isPublicHttpsUrl } from '@aera/domain'
import type { WebhookTransport } from '@aera/db'

function privateAddress(address: string): boolean {
  const version = isIP(address)
  if (version === 4) {
    const [a, b] = address.split('.').map((part) => Number(part))
    if (a === undefined || b === undefined) return true
    if (a === 10 || a === 127 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    return false
  }
  if (version === 6) {
    const normalized = address.toLowerCase()
    return (
      normalized === '::1' ||
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe80')
    )
  }
  return true
}

/** HTTPS POST with a DNS check so a public name cannot resolve to a private address. */
export function createHttpsWebhookTransport(): WebhookTransport {
  return async ({ url, body, headers }) => {
    if (!isPublicHttpsUrl(url)) throw new Error('SSRF_BLOCKED')
    const host = new URL(url).hostname
    if (isIP(host)) {
      if (privateAddress(host)) throw new Error('SSRF_BLOCKED')
    } else {
      const records = await lookup(host, { all: true, verbatim: true })
      if (records.length === 0 || records.some((record) => privateAddress(record.address)))
        throw new Error('SSRF_BLOCKED')
    }
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    })
    return { status: response.status }
  }
}
