import type { ConnectorCredentials, CredentialStore } from './contract'
import { ConnectorError } from './errors'

/** Server-side credential handling: log redaction and OAuth token sets. */

const SECRET_KEY_PATTERN =
  /(authorization|token|secret|password|api[-_]?key|refresh|credential|cookie|signature)/i

export const REDACTED = '[REDACTED]'

/** Deep-redacts secret-looking keys before anything reaches logs (blueprint §58, §60). */
export function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SECRET_KEY_PATTERN.test(k) ? REDACTED : redactSecrets(v),
      ]),
    ) as T
  }
  return value
}

// ---------------------------------------------------------------------------------------------
/**
 * Provider-neutral OAuth 2.0 token handling (ADR-017). Connectors keep their provider's token
 * endpoint and request format; this module owns the vault field names, expiry checks and the
 * per-connection serialisation of refreshes.
 */

/** Vault fields of an OAuth connection. Never sent to clients or logs. */
export const OAUTH_FIELDS = {
  accessToken: 'accessToken',
  refreshToken: 'refreshToken',
  expiresAt: 'expiresAt',
  lifecycle: 'oauthLifecycle',
  /** Server-selected endpoint for providers whose authorization server varies by tenant/DC. */
  tokenUrl: 'oauthTokenUrl',
} as const

/**
 * Some providers issue only a long-lived access token. Missing `refreshToken` means reconnect is
 * required after provider rejection; missing `expiresAt` means AERA must not invent an expiry.
 */
export type OAuthTokens = { accessToken: string; refreshToken?: string; expiresAt?: string }

/** Mapping of provider-specific token-response fields to AERA's normalized token set. */
export type OAuthTokenResponseMapping = {
  accessTokenPath?: string
  refreshTokenPath?: string | false
  expiresInPath?: string | false
}

/**
 * Server-side OAuth application credentials. They come from server configuration only, never
 * from the vault payload or a client request.
 */
export type OAuthClientConfig = {
  clientId: string
  clientSecret: string
  redirectUri: string
  /** Default fixed token endpoint for ordinary providers and the default DC. */
  tokenUrl?: string
  /**
   * Additional exact token endpoints the server permits for this OAuth app (multi-DC providers).
   * A per-connection endpoint is usable only when it is present here or equals `tokenUrl`.
   */
  tokenUrls?: readonly string[]
  /** Exact server-owned allow predicate for authenticated per-account token endpoints. */
  allowTokenUrl?: (url: string) => boolean
  /** How a refresh request is sent: query string of a GET, a JSON POST body or a form POST. */
  tokenRequest?: 'query' | 'json' | 'form'
  /** Token endpoint client authentication: body parameters (default) or an HTTP Basic header. */
  clientAuth?: 'body' | 'basic'
  /**
   * Server-configured headers every API request of this client carries (e.g. a developer
   * token). Never part of a stored or user-supplied configuration.
   */
  headers?: Readonly<Record<string, string>>
}

export type OAuthClients = Readonly<Record<string, OAuthClientConfig>>

/**
 * Returns an exact server-allowlisted HTTPS token endpoint. A stored per-connection endpoint can
 * select another DC, but can never introduce a host that was not present in server configuration.
 */
export function allowedOAuthTokenUrl(client: OAuthClientConfig, candidate?: string): string | null {
  const selected = candidate ?? client.tokenUrl
  if (!selected) return null
  const allowed = new Set(
    [client.tokenUrl, ...(client.tokenUrls ?? [])].filter((value): value is string => !!value),
  )
  if (!allowed.has(selected) && !client.allowTokenUrl?.(selected)) return null
  try {
    const url = new URL(selected)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      return null
  } catch {
    return null
  }
  return selected
}

/**
 * Token request parameters and headers for one client: with `basic` client authentication the
 * credentials go to an `Authorization: Basic` header (RFC 6749 §2.3.1) and leave the body.
 */
export function tokenRequestAuth(
  client: OAuthClientConfig,
  params: Readonly<Record<string, string>>,
): { params: Record<string, string>; headers: Record<string, string> } {
  if (client.clientAuth !== 'basic') {
    return {
      params: { ...params, client_id: client.clientId, client_secret: client.clientSecret },
      headers: {},
    }
  }
  const pair = `${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`
  return {
    params: { ...params },
    headers: { authorization: `Basic ${Buffer.from(pair).toString('base64')}` },
  }
}

/** Refresh this long before the provider's expiry, so a request never starts with a dying token. */
export const OAUTH_REFRESH_MARGIN_MS = 5 * 60_000

const MAX_TOKEN = 4_096
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000- \u007f]/
const PATH_SEGMENT = /^[A-Za-z0-9_-]{1,128}$/
const ACCESS_ONLY = 'access_only'

export function isSafeToken(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_TOKEN &&
    !UNSAFE.test(value)
  )
}

/**
 * The token set stored for a connection, or null when the credentials are not OAuth ones.
 * Legacy/ordinary OAuth sets remain recognizable by refreshToken+expiresAt. Access-token-only
 * OAuth is explicit via a server-written lifecycle marker so private integrations that happen to
 * use an `accessToken` credential are never reclassified as OAuth.
 */
export function readOAuthTokens(credentials: ConnectorCredentials): OAuthTokens | null {
  const accessToken = credentials[OAUTH_FIELDS.accessToken]
  const refreshToken = credentials[OAUTH_FIELDS.refreshToken]
  const expiresAt = credentials[OAUTH_FIELDS.expiresAt]
  const accessOnly = credentials[OAUTH_FIELDS.lifecycle] === ACCESS_ONLY
  if (!isSafeToken(accessToken)) return null
  if (
    !accessOnly &&
    (!isSafeToken(refreshToken) || !expiresAt || Number.isNaN(Date.parse(expiresAt)))
  )
    return null
  if (refreshToken !== undefined && !isSafeToken(refreshToken)) return null
  if (
    expiresAt !== undefined &&
    (typeof expiresAt !== 'string' || expiresAt.length > 64 || Number.isNaN(Date.parse(expiresAt)))
  )
    return null
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  }
}

export function oauthCredentials(tokens: OAuthTokens): Record<string, string> {
  const accessOnly = !tokens.refreshToken || !tokens.expiresAt
  return {
    [OAUTH_FIELDS.accessToken]: tokens.accessToken,
    ...(tokens.refreshToken ? { [OAUTH_FIELDS.refreshToken]: tokens.refreshToken } : {}),
    ...(tokens.expiresAt ? { [OAUTH_FIELDS.expiresAt]: tokens.expiresAt } : {}),
    ...(accessOnly ? { [OAUTH_FIELDS.lifecycle]: ACCESS_ONLY } : {}),
  }
}

export function needsRefresh(tokens: OAuthTokens, now: Date, marginMs = OAUTH_REFRESH_MARGIN_MS) {
  return tokens.expiresAt ? Date.parse(tokens.expiresAt) - marginMs <= now.getTime() : false
}

function responsePath(body: unknown, path: string): unknown {
  let current: unknown = body
  for (const segment of path.split('.')) {
    if (!PATH_SEGMENT.test(segment) || !current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/**
 * Reads a token response. Standard OAuth names are defaults, while a preset may point to nested
 * or differently named fields and may explicitly declare that refresh/expiry do not exist.
 */
export function tokensFromResponse(
  body: unknown,
  now: Date,
  previousRefreshToken?: string,
  mapping: OAuthTokenResponseMapping = {},
): OAuthTokens {
  const accessToken = responsePath(body, mapping.accessTokenPath ?? 'access_token')
  const refreshPath =
    mapping.refreshTokenPath === undefined ? 'refresh_token' : mapping.refreshTokenPath
  let refreshToken: string | undefined

  if (!isSafeToken(accessToken))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Token response has no usable access token')
  if (refreshPath !== false) {
    const candidate = responsePath(body, refreshPath) ?? previousRefreshToken
    if (!isSafeToken(candidate))
      throw new ConnectorError(
        'PROVIDER_SCHEMA_CHANGED',
        'Token response has no usable refresh token',
      )
    refreshToken = candidate
  }

  const expiryPath = mapping.expiresInPath === undefined ? 'expires_in' : mapping.expiresInPath
  if (expiryPath === false)
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
    }

  const expiresIn = Number(responsePath(body, expiryPath))
  const seconds =
    Number.isFinite(expiresIn) && expiresIn > 0 ? Math.min(expiresIn, 31_536_000) : 3_600
  return {
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    expiresAt: new Date(now.getTime() + seconds * 1_000).toISOString(),
  }
}

const inflight = new Map<string, Promise<OAuthTokens>>()

/**
 * Returns a usable token set for one connection.
 *
 * - At most one refresh per connection runs at a time in this process; concurrent callers
 *   wait for it and share its result.
 * - Before refreshing, the latest stored tokens are re-read: another request (or process) may
 *   have rotated them already, and refresh tokens that rotate can be used only once.
 * - The rotated pair is persisted before it is returned, so a token is never used that the
 *   vault does not hold.
 * - Without a credential store nothing can be persisted, so an expired token is reported as
 *   AUTH_EXPIRED instead of being refreshed (a rotation would lose the only valid refresh token).
 * - A provider that issued no refresh token stays usable while its access token is accepted;
 *   after expiry/rejection the customer must reconnect.
 *
 * `rejected` is the access token a provider just answered 401 for: it forces one refresh
 * unless the store already holds a different token.
 */
export async function usableOAuthTokens(input: {
  key: string
  current: OAuthTokens
  store?: CredentialStore | undefined
  now: () => Date
  rejected?: string
  refresh: (refreshToken: string) => Promise<OAuthTokens>
}): Promise<OAuthTokens> {
  const stale = (t: OAuthTokens) =>
    needsRefresh(t, input.now()) ||
    (input.rejected !== undefined && t.accessToken === input.rejected)
  if (!stale(input.current)) return input.current
  const running = inflight.get(input.key)
  if (running) {
    const shared = await running
    if (!stale(shared)) return shared
  }
  const store = input.store
  if (!store) throw new ConnectorError('AUTH_EXPIRED', 'The access token expired; reconnect')
  // The in-process map above shares one refresh between callers here; `exclusive` extends that
  // to other processes, and the re-read inside it picks up a token another process rotated.
  const serialised = <T>(fn: () => Promise<T>) => (store.exclusive ? store.exclusive(fn) : fn())
  const task = serialised(async () => {
    const stored = await store.load()
    const latest = readOAuthTokens(stored) ?? input.current
    if (!stale(latest)) return latest
    if (!latest.refreshToken)
      throw new ConnectorError('AUTH_EXPIRED', 'The access token is no longer usable; reconnect')
    let rotated: OAuthTokens
    try {
      rotated = await input.refresh(latest.refreshToken)
    } catch (error) {
      if (!(error instanceof ConnectorError) || error.code !== 'VALIDATION_FAILED') throw error
      throw new ConnectorError('AUTH_REVOKED', 'The provider refused to refresh the access token')
    }
    await store.save({ ...stored, ...oauthCredentials(rotated) })
    return rotated
  })
  inflight.set(input.key, task)
  try {
    return await task
  } finally {
    if (inflight.get(input.key) === task) inflight.delete(input.key)
  }
}
