import {
  WAZZUP_LABEL_CONTACTS_URL,
  type WazzupReadTransport,
} from './wazzup-label-first-read'

/**
 * Fetches only one page of OAuth-customer contacts from Wazzup Label.
 * The partner Basic secret, White Label /accounts and /channels endpoints,
 * arbitrary URLs, redirects and raw vendor errors are strictly excluded.
 *
 * This is an authorization capability probe, NOT an account-id proof and NOT
 * a first import. Never log response JSON: contacts contain personal data.
 * https://wazzup24.com/help/api/contacts/
 */
const MAX_BYTES = 64 * 1024
const TIMEOUT_MS = 8_000
const SAFE_AUTH = /^Bearer [\x21-\x7e]{1,4096}$/

function transportError(): never {
  throw new Error('WAZZUP_LABEL_CONTACT_READ_FAILED')
}

async function boundedJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? ''
  if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return transportError()
  const claimedSize = response.headers.get('content-length')
  if (claimedSize !== null &&
      (!/^\d+$/.test(claimedSize) || Number(claimedSize) > MAX_BYTES))
    return transportError()
  if (!response.body) return transportError()
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > MAX_BYTES) return transportError()
      chunks.push(Buffer.from(chunk.value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as unknown
}

/** Construct with a private fetcher only in tests; no provider URL is configurable. */
export function wazzupLabelContactsHttp(
  fetcher: typeof fetch = fetch,
): WazzupReadTransport {
  return async (request) => {
    if (
      request.url !== WAZZUP_LABEL_CONTACTS_URL ||
      !SAFE_AUTH.test(request.headers.authorization ?? '') ||
      request.headers.accept !== 'application/json' ||
      Object.keys(request.headers).some((key) => !['authorization', 'accept'].includes(key))
    ) return transportError()

    try {
      const response = await fetcher(WAZZUP_LABEL_CONTACTS_URL, {
        method: 'GET',
        headers: request.headers,
        cache: 'no-store',
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      // Error bodies may contain credentials. Return the status ONLY.
      if (response.status !== 200) return { status: response.status, body: null }
      return { status: 200, body: await boundedJson(response) }
    } catch {
      // Hide response bodies, user PII and socket/URL details.
      return transportError()
    }
  }
}
