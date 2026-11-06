import {
  ConnectorError,
  readOAuthTokens,
  tokensFromResponse,
  usableOAuthTokens,
  type CredentialStore,
  type OAuthClientConfig,
  type OAuthTokens,
} from '@aera/connector-sdk'
import { amoBaseUrl, inspectToken, type AmoConfig } from './config'

export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
export const REQUEST_TIMEOUT_MS = 20_000

export type AmoRequest = {
  url: string
  headers: Readonly<Record<string, string>>
  /**
   * GET by default. POST (JSON body) is used for the OAuth token endpoint and, on an explicit
   * user action, the Amma agents API; DELETE only for removing an agent AERA created.
   */
  method?: 'POST' | 'PATCH' | 'DELETE'
  body?: string
}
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
      method: request.method ?? 'GET',
      headers:
        request.body !== undefined
          ? { ...request.headers, 'Content-Type': 'application/json' }
          : request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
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
  /**
   * One provider mutation (ADR-023): sent once, never retried after a provider answer, because a
   * 5xx or timeout may already have applied it. Only a 401 is retried after a token refresh: amoCRM
   * rejects an unauthenticated request before acting on it. Any status is returned to the caller.
   */
  write(method: 'POST' | 'PATCH', path: string, body: unknown): Promise<AmoResponse>
}

/** OAuth mode: the token set is refreshed through the vault when it expires or is rejected. */
export type AmoOAuthOptions = {
  client: OAuthClientConfig
  /** Serialisation key of the connection's refreshes. */
  key: string
  store?: CredentialStore | undefined
}

/**
 * Builds a client for one account. The host comes from the validated subdomain and a fixed zone,
 * so the connector never contacts an address the user typed. Errors carry no token or body.
 *
 * Credentials holding an OAuth set (`refreshToken`, `expiresAt`) are refreshed when the access
 * token is close to expiry or amoCRM answers 401: once, with the rotated pair written to the
 * vault before it is used. Without an OAuth client configured such a set is used until it expires.
 * Any other `accessToken` is a long-lived token of a private integration.
 */
export function createAmoClient(options: {
  config: Pick<AmoConfig, 'subdomain' | 'zone'>
  token: string | undefined
  transport: AmoTransport
  now: () => Date
  credentials?: Readonly<Record<string, string>>
  oauth?: AmoOAuthOptions | undefined
}): AmoClient {
  const base = amoBaseUrl(options.config)
  let tokens: OAuthTokens | null = options.credentials ? readOAuthTokens(options.credentials) : null
  const oauth = options.oauth

  async function oauthToken(current: OAuthTokens, rejected?: string): Promise<string> {
    if (!oauth) {
      if (
        rejected ||
        !current.expiresAt ||
        Date.parse(current.expiresAt) <= options.now().getTime()
      )
        throw new ConnectorError('AUTH_EXPIRED', 'amoCRM access token has expired')
      return current.accessToken
    }
    const client = oauth.client
    tokens = await usableOAuthTokens({
      key: oauth.key,
      current,
      store: oauth.store,
      now: options.now,
      ...(rejected ? { rejected } : {}),
      refresh: (refreshToken) =>
        refreshAmoTokens({
          config: options.config,
          client,
          refreshToken,
          transport: options.transport,
          now: options.now,
        }),
    })
    return tokens.accessToken
  }

  const send = (path: string, search: string, token: string) =>
    options.transport({
      url: `${base}/api/v4/${path}${search ? `?${search}` : ''}`,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/hal+json' },
    })
  const mutate = (method: 'POST' | 'PATCH', path: string, body: string, token: string) =>
    options.transport({
      url: `${base}/api/v4/${path}`,
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/hal+json' },
      body,
    })

  return {
    async get(path, query = {}) {
      const search = new URLSearchParams(query).toString()
      if (tokens) {
        const token = await oauthToken(tokens)
        let response = await send(path, search, token)
        // One refresh after a 401: the token may have been rotated elsewhere or revoked early.
        if (response.status === 401 && oauth && tokens)
          response = await send(path, search, await oauthToken(tokens, token))
        if (response.status === 200 || response.status === 204) return response
        throw statusError(response, 'usable')
      }
      const state = inspectToken(options.token, options.now())
      if (state.kind === 'missing')
        throw new ConnectorError('AUTH_INVALID', 'amoCRM access token is missing')
      if (state.kind === 'expired')
        throw new ConnectorError('AUTH_EXPIRED', 'amoCRM access token has expired')
      const response = await send(path, search, options.token!)
      if (response.status === 200 || response.status === 204) return response
      throw statusError(response, state.kind)
    },
    async write(method, path, payload) {
      if (!/^[a-z_]+(?:\/\d{1,20})?$/.test(path))
        throw new ConnectorError('VALIDATION_FAILED', 'amoCRM write path is not allowlisted')
      const body = JSON.stringify(payload)
      if (tokens) {
        const token = await oauthToken(tokens)
        const response = await mutate(method, path, body, token)
        if (response.status === 401 && oauth && tokens)
          return mutate(method, path, body, await oauthToken(tokens, token))
        return response
      }
      const state = inspectToken(options.token, options.now())
      if (state.kind === 'missing')
        throw new ConnectorError('AUTH_INVALID', 'amoCRM access token is missing')
      if (state.kind === 'expired')
        throw new ConnectorError('AUTH_EXPIRED', 'amoCRM access token has expired')
      return mutate(method, path, body, options.token!)
    },
  }
}

const AMO_AUTHORIZE_URL = 'https://www.amocrm.ru/oauth'
// developers.kommo.com/docs/oauth-20: the same flow on Kommo's own consent page.
const KOMMO_AUTHORIZE_URL = 'https://www.kommo.com/oauth'

/**
 * The consent page. `redirect_uri` is fixed in the integration settings, so it is not sent;
 * with `mode=post_message` the redirect happens in the window that opened the page.
 */
export function amoAuthorizeUrl(clientId: string, state: string, kommo = false): string {
  const url = new URL(kommo ? KOMMO_AUTHORIZE_URL : AMO_AUTHORIZE_URL)
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('state', state)
  url.searchParams.set('mode', 'post_message')
  return url.toString()
}

async function tokenRequest(
  config: Pick<AmoConfig, 'subdomain' | 'zone'>,
  body: Record<string, string>,
  transport: AmoTransport,
  now: () => Date,
): Promise<OAuthTokens> {
  const response = await transport({
    url: `${amoBaseUrl(config)}/oauth2/access_token`,
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: JSON.stringify(body),
  })
  if (response.status >= 500 || response.status === 429)
    throw new ConnectorError(
      'PROVIDER_UNAVAILABLE',
      `amoCRM token endpoint HTTP ${response.status}`,
    )
  if (response.status !== 200)
    throw new ConnectorError('VALIDATION_FAILED', `amoCRM token endpoint HTTP ${response.status}`)
  return tokensFromResponse(response.body, now())
}

/** Exchanges the one-time authorization code (valid 20 minutes) at the account host. */
export function exchangeAmoCode(input: {
  config: Pick<AmoConfig, 'subdomain' | 'zone'>
  client: OAuthClientConfig
  code: string
  transport: AmoTransport
  now: () => Date
}): Promise<OAuthTokens> {
  return tokenRequest(
    input.config,
    {
      client_id: input.client.clientId,
      client_secret: input.client.clientSecret,
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.client.redirectUri,
    },
    input.transport,
    input.now,
  )
}

/** amoCRM refresh tokens are single-use: every refresh returns the next pair. */
export function refreshAmoTokens(input: {
  config: Pick<AmoConfig, 'subdomain' | 'zone'>
  client: OAuthClientConfig
  refreshToken: string
  transport: AmoTransport
  now: () => Date
}): Promise<OAuthTokens> {
  return tokenRequest(
    input.config,
    {
      client_id: input.client.clientId,
      client_secret: input.client.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
      redirect_uri: input.client.redirectUri,
    },
    input.transport,
    input.now,
  )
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
