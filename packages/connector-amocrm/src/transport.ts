import { ConnectorError } from '@aera/connector-sdk'
import { amoBaseUrl, inspectToken, type AmoConfig } from './config'

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
export const REQUEST_TIMEOUT_MS = 20_000

export type AmoRequest = { url: string; headers: Readonly<Record<string, string>> }
export type AmoResponse = {
  status: number
  headers: Readonly<Record<string, string | undefined>>
  /** Parsed JSON, or null for an empty body (amoCRM answers an empty list with 204). */
  body: unknown
}
/** Test seam. Production uses {@link fetchTransport}. */
export type AmoTransport = (request: AmoRequest) => Promise<AmoResponse>

export const fetchTransport: AmoTransport = async (request) => {
  let response: Response
  try {
    response = await fetch(request.url, {
      headers: request.headers,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new ConnectorError('PROVIDER_UNAVAILABLE', 'amoCRM is unreachable')
  }
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (declared > MAX_RESPONSE_BYTES)
    throw new ConnectorError('PROVIDER_UNAVAILABLE', 'amoCRM response is too large')
  const text = await response.text()
  if (text.length > MAX_RESPONSE_BYTES)
    throw new ConnectorError('PROVIDER_UNAVAILABLE', 'amoCRM response is too large')
  let body: unknown = null
  if (text.length > 0) {
    try {
      body = JSON.parse(text)
    } catch {
      if (response.ok)
        throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'amoCRM returned non-JSON')
    }
  }
  return {
    status: response.status,
    headers: {
      'retry-after': response.headers.get('retry-after') ?? undefined,
    },
    body,
  }
}

export type AmoClient = {
  get(path: string, query?: Record<string, string>): Promise<AmoResponse>
}

/**
 * Builds a client for one account. The host comes from the validated subdomain and a fixed zone,
 * so the connector never contacts an address the user typed. Errors carry no token or body.
 */
export function createAmoClient(options: {
  config: Pick<AmoConfig, 'subdomain' | 'zone'>
  token: string | undefined
  transport: AmoTransport
  now: () => Date
}): AmoClient {
  const base = amoBaseUrl(options.config)
  return {
    async get(path, query = {}) {
      const state = inspectToken(options.token, options.now())
      if (state.kind === 'missing')
        throw new ConnectorError('AUTH_INVALID', 'amoCRM access token is missing')
      if (state.kind === 'expired')
        throw new ConnectorError('AUTH_EXPIRED', 'amoCRM access token has expired')
      const search = new URLSearchParams(query).toString()
      const response = await options.transport({
        url: `${base}/api/v4/${path}${search ? `?${search}` : ''}`,
        headers: { Authorization: `Bearer ${options.token}`, Accept: 'application/hal+json' },
      })
      if (response.status === 200 || response.status === 204) return response
      throw statusError(response, state.kind)
    },
  }
}

function statusError(response: AmoResponse, token: 'opaque' | 'usable'): ConnectorError {
  const { status } = response
  if (status === 401)
    // A well-formed, unexpired token that amoCRM rejects was revoked (integration disabled or
    // access withdrawn); anything else is simply not a valid token for this account.
    return token === 'usable'
      ? new ConnectorError('AUTH_REVOKED', 'amoCRM revoked the access token')
      : new ConnectorError('AUTH_INVALID', 'amoCRM rejected the access token')
  if (status === 403)
    return new ConnectorError('AUTH_SCOPE_MISSING', 'The token user lacks access to this data')
  if (status === 402)
    return new ConnectorError('PROVIDER_UNAVAILABLE', 'The amoCRM account is not paid')
  if (status === 429) {
    const header = response.headers['retry-after'] ?? ''
    const seconds = /^\d+$/.test(header) ? Number(header) : 2
    return new ConnectorError('RATE_LIMITED', 'amoCRM rate limit reached', {
      retryAfterSeconds: Math.min(3_600, Math.max(1, seconds)),
    })
  }
  if (status >= 500) return new ConnectorError('PROVIDER_UNAVAILABLE', `amoCRM HTTP ${status}`)
  return new ConnectorError('VALIDATION_FAILED', `amoCRM HTTP ${status}`)
}
