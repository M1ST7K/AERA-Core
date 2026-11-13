import {
  WAZZUP_LABEL_TOKEN,
  type wazzupLabelCodeExchange,
  wazzupLabelTokensFromResponse,
  type WazzupLabelTokens,
} from './wazzup-label-oauth'

/**
 * Server-only transport for Wazzup Label authorization-code and refresh exchanges.
 * No provider-controlled URL, automatic redirect, unbounded response or raw HTTP error
 * may reach logs or the browser. This does not activate a customer connection: callers
 * must first consume the workspace-bound OAuth state, and then persist the grant in the
 * encrypted tenant vault bound to the consumed signed AERA owner/workspace flow.\n * Wazzup Label does NOT expose account introspection (vendor confirmation\n * 2026-11-13); do not claim this method independently verifies the account.
 *
 * https://wazzup24.com/help/api/auth-full/
 */
export type WazzupLabelTokenRequest = ReturnType<typeof wazzupLabelCodeExchange>
export type WazzupLabelHttpTransport = (url: string, init: RequestInit) => Promise<Response>

const MAX_RESPONSE_BYTES = 16 * 1024

export class WazzupLabelExchangeError extends Error {
  constructor() {
    super('WAZZUP_LABEL_TOKEN_EXCHANGE_FAILED')
    this.name = 'WazzupLabelExchangeError'
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  const contentType = response.headers.get('content-type') ?? ''
  if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) throw new Error('INVALID_CONTENT_TYPE')
  const size = response.headers.get('content-length')
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_RESPONSE_BYTES))
    throw new Error('RESPONSE_TOO_LARGE')
  if (!response.body) throw new Error('EMPTY_RESPONSE')

  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error('RESPONSE_TOO_LARGE')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown
}

export async function exchangeWazzupLabelTokens(
  request: WazzupLabelTokenRequest,
  now: Date,
  transport: WazzupLabelHttpTransport = fetch,
): Promise<WazzupLabelTokens> {
  // Even an erroneously constructed request cannot turn this into an SSRF primitive.
  if (
    request.url !== WAZZUP_LABEL_TOKEN ||
    request.method !== 'POST' ||
    !request.headers.authorization?.startsWith('Basic ') ||
    request.headers['content-type'] !== 'application/json'
  )
    throw new WazzupLabelExchangeError()

  try {
    const response = await transport(WAZZUP_LABEL_TOKEN, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status !== 200) throw new Error('HTTP_REJECTED')
    return wazzupLabelTokensFromResponse(await boundedJson(response), now)
  } catch {
    // Token responses may contain customer credentials. Never forward their bodies,
    // URLs, network exception details or vendor messages into public errors.
    throw new WazzupLabelExchangeError()
  }
}
