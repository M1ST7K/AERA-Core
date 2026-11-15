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

const MAX_RESPONSE_BYTES = 32 * 1024

/** Safe, bounded failure categories; never contain provider JSON, tokens or account identities. */
export type WazzupLabelExchangeFailure =
  | 'partner_access'
  | 'authorization_rejected'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'invalid_response'
  | 'unexpected_status'
  | 'invalid_media_type'
  | 'invalid_json'
  | 'invalid_grant'
  | 'response_too_large'
  | 'network'

export class WazzupLabelExchangeError extends Error {
  constructor(readonly reason: WazzupLabelExchangeFailure = 'network') {
    super('WAZZUP_LABEL_TOKEN_EXCHANGE_FAILED')
    this.name = 'WazzupLabelExchangeError'
  }
}

/** Classification uses only the numeric status, never untrusted upstream body or headers. */
function failureForHttpStatus(status: number): WazzupLabelExchangeFailure {
  if (status === 401 || status === 403) return 'partner_access'
  if (status === 400 || status === 422) return 'authorization_rejected'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'upstream_unavailable'
  return 'unexpected_status'
}

async function boundedJson(response: Response): Promise<unknown> {
  // JSON suffix media types are legal JSON responses; unrelated MIME types
  // never qualify as successful grants even if their content resembles JSON.
  const contentType = response.headers.get('content-type') ?? ''
  if (!/^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)(?:\s*;|\s*$)/i.test(contentType))
    throw new WazzupLabelExchangeError('invalid_media_type')
  const size = response.headers.get('content-length')
  if (size !== null && (!/^\d+$/.test(size) || Number(size) > MAX_RESPONSE_BYTES))
    throw new WazzupLabelExchangeError('response_too_large')
  if (!response.body) throw new WazzupLabelExchangeError('invalid_json')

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
        throw new WazzupLabelExchangeError('response_too_large')
      }
      chunks.push(Buffer.from(value))
    }
  } catch (error) {
    if (error instanceof WazzupLabelExchangeError) throw error
    throw new WazzupLabelExchangeError('network')
  } finally {
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8')) as unknown
  } catch {
    throw new WazzupLabelExchangeError('invalid_json')
  }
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

  let response: Response
  try {
    response = await transport(WAZZUP_LABEL_TOKEN, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    // A failed fetch or blocked redirect is not a provider HTTP rejection.
    throw new WazzupLabelExchangeError('network')
  }
  if (!response.ok)
    throw new WazzupLabelExchangeError(failureForHttpStatus(response.status))
  const body = await boundedJson(response)
  try {
    return wazzupLabelTokensFromResponse(body, now)
  } catch {
    // Only static categories cross the owner boundary; no JSON, token,
    // response headers, partner Basic or OAuth code is forwarded or logged.
    throw new WazzupLabelExchangeError('invalid_grant')
  }
}
