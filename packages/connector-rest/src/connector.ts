import {
  allowedOAuthTokenUrl,
  buildEnvelope,
  ConnectorError,
  isConnectorError,
  defineConnector,
  OAUTH_FIELDS,
  readOAuthTokens,
  sha256,
  stableStringify,
  tokenRequestAuth,
  tokensFromResponse,
  usableOAuthTokens,
  type ConnectorContext,
  type CredentialStore,
  type OAuthClients,
  type OAuthTokens,
  type ConnectorDefinition,
  type EntityRef,
  type NormalizedEnvelope,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import {
  CAPABILITY_FOR_TYPE,
  defineCapabilities,
  isOutcomeBearing,
  type CanonicalType,
  type ConnectorCapabilities,
  type EntityFieldMap,
  type ErrorCode,
} from '@aera/domain'
import {
  authHeaders,
  REST_CONNECTOR_KEY,
  resourceUrl,
  secretFieldsFor,
  type RestConfig,
  type RestEntityType,
  type RestResource,
} from './config'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from './egress'
import { extractRecord, fieldMapFor, parseTsv } from './extract'
import { RestHttpError, safeGetJson, type JsonResponse, type SafeRequest } from './http'
import { readPath, scalarString } from './paths'
import { formatInstant, renderTemplate, SECRET_FIELDS } from './template'

export const REST_CONNECTOR_VERSION = '1.0.0'

/** Bounded work per batch and per scan, so no configuration can request "all history forever". */
export const MAX_PAGES_PER_BATCH = 20
export const MAX_RECORDS_PER_RESOURCE_SCAN = 10_000
const MAX_WATERMARK_IDS = 200
const MAX_PROVIDER_NEXT_URL = 8_192

type Watermark = { at: string; ids: string[] }
type PageState = {
  page?: number
  offset?: number
  cursor?: string
  nextUrl?: string
  day?: string
}

type ScanState = {
  v: 1
  /** Index of the resource being scanned; resources.length means the scan is complete. */
  r: number
  page: PageState | null
  seen: number
  /** Committed high-watermarks per resource (last complete scan). */
  hw: Record<string, Watermark>
  /** Watermarks observed during the current scan, committed when the resource completes. */
  pending: Record<string, Watermark>
}

const fresh = (hw: Record<string, Watermark> = {}): ScanState => ({
  v: 1,
  r: 0,
  page: null,
  seen: 0,
  hw,
  pending: {},
})

function decodeCursor(cursor: string | null): ScanState {
  if (!cursor) return fresh()
  try {
    const state = JSON.parse(cursor) as ScanState
    if (state.v === 1 && typeof state.r === 'number' && state.hw && state.pending) return state
  } catch {
    // fall through
  }
  throw new ConnectorError('SYNC_CURSOR_INVALID', 'Sync cursor could not be decoded')
}

/** Capabilities follow from the configured resources and what the mapping can deliver. */
export function restCapabilities(
  config: Pick<RestConfig, 'resources'>,
  fieldMaps: Record<string, EntityFieldMap> = {},
): ConnectorCapabilities {
  const flags: Partial<Record<string, boolean>> = {}
  let expectedValue = false
  let verifiedRevenue = false
  let customStatuses = false
  let adSpend = false
  for (const resource of config.resources) {
    flags[CAPABILITY_FOR_TYPE[resource.entityType]] = true
    const map = fieldMaps[resource.key] ?? {}
    if (map.status) customStatuses = true
    if (isOutcomeBearing(resource.entityType) && map.amount && map.currency) expectedValue = true
    if (resource.entityType === 'payment' && map.amount && map.currency && map.confirmed)
      verifiedRevenue = true
    if (resource.entityType === 'marketing_performance' && map.amount && map.currency)
      adSpend = true
  }
  return defineCapabilities({
    ...flags,
    outcomes: config.resources.some((r) => isOutcomeBearing(r.entityType)),
    expectedValue,
    verifiedRevenue,
    adSpend,
    polling: true,
    historicalSync: true,
    incrementalSync: true,
    customStatuses,
  })
}

export function httpStatusError(response: JsonResponse): ConnectorError {
  const status = response.status
  if (status === 401 || status === 403) {
    const challenge = String(response.headers['www-authenticate'] ?? '').toLowerCase()
    const code: ErrorCode =
      status === 403
        ? 'AUTH_SCOPE_MISSING'
        : challenge.includes('expired')
          ? 'AUTH_EXPIRED'
          : challenge.includes('revoked')
            ? 'AUTH_REVOKED'
            : 'AUTH_INVALID'
    return new ConnectorError(code, `Provider rejected the credentials (HTTP ${status})`)
  }
  if (status === 429) {
    // MoySklad JSON API 1.2 sends X-Lognex-Retry-After in MILLISECONDS.
    // Prefer that provider-specific value to RFC Retry-After (seconds or HTTP date).
    // Never parse client-controlled values as arbitrary expressions, and cap the delay.
    const moyskladMs = String(response.headers['x-lognex-retry-after'] ?? '')
    const retryAfter = String(response.headers['retry-after'] ?? '')
    const providerMilliseconds = /^\d+$/.test(moyskladMs) ? Number(moyskladMs) : NaN
    const providerSeconds = Number.isFinite(providerMilliseconds)
      ? Math.ceil(providerMilliseconds / 1_000)
      : NaN
    const standardSeconds = /^\d+$/.test(retryAfter)
      ? Number(retryAfter)
      : Number.isNaN(Date.parse(retryAfter))
        ? 60
        : Math.ceil((Date.parse(retryAfter) - Date.now()) / 1_000)
    const seconds = Number.isFinite(providerSeconds) ? providerSeconds : standardSeconds
    return new ConnectorError('RATE_LIMITED', 'Provider rate limit reached', {
      retryAfterSeconds: Math.min(3_600, Math.max(1, seconds)),
    })
  }
  if (status >= 500) return new ConnectorError('PROVIDER_UNAVAILABLE', `Provider HTTP ${status}`)
  const providerCode = providerErrorNumber(response.body)
  return new ConnectorError(
    'VALIDATION_FAILED',
    `Provider HTTP ${status} for the resource path${providerCode ? ` (provider error ${providerCode})` : ''}`,
  )
}

/**
 * The provider's own numeric error code (MoySklad `errors[0].code`, e.g. 1062), for diagnostics.
 * Only a bounded integer leaves the body: never provider text, which may echo request data.
 */
export function providerErrorNumber(body: unknown): number | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null
  const errors = (body as Record<string, unknown>)['errors']
  const first = Array.isArray(errors) ? (errors[0] as unknown) : null
  const code =
    first && typeof first === 'object' ? (first as Record<string, unknown>)['code'] : null
  return typeof code === 'number' && Number.isInteger(code) && code > 0 && code < 1_000_000
    ? code
    : null
}

/**
 * Yandex Direct's Reports API returns error_code inside a bounded JSON error body,
 * even when the successful response is TSV. Do not expose provider text or tokens.
 * App-registration code 58 requires action by AERA's developer (not a user OAuth retry).
 */
export function yandexDirectHttpError(response: JsonResponse): ConnectorError {
  let data: unknown = response.body
  if (typeof data === 'string') {
    if (data.length > 16_384) return httpStatusError(response)
    try {
      data = JSON.parse(data) as unknown
    } catch {
      return httpStatusError(response)
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return httpStatusError(response)
  const error = (data as Record<string, unknown>)['error']
  if (!error || typeof error !== 'object' || Array.isArray(error)) return httpStatusError(response)
  const code = (error as Record<string, unknown>)['error_code']
  if (code === 58)
    return new ConnectorError(
      'PROVIDER_APP_APPROVAL_REQUIRED',
      'Yandex Direct app is not approved for API access',
    )
  if (code === 53)
    return new ConnectorError('AUTH_INVALID', 'Yandex Direct rejected the OAuth grant')
  if (code === 54 || code === 513 || code === 3000)
    return new ConnectorError('AUTH_SCOPE_MISSING', 'Yandex Direct account has no API access')
  return httpStatusError(response)
}

export function connectorErrorFromHttp(error: unknown): ConnectorError {
  if (error instanceof ConnectorError) return error
  if (error instanceof RestHttpError) {
    if (error.failure === 'TIMEOUT' || error.failure === 'NETWORK')
      return new ConnectorError('PROVIDER_UNAVAILABLE', error.message)
    if (error.failure === 'INVALID_JSON')
      return new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Response is not JSON')
    return new ConnectorError('VALIDATION_FAILED', error.message)
  }
  return new ConnectorError('PROVIDER_UNAVAILABLE', 'Unexpected transport failure')
}

/** Test seam: serves requests without a network (contract tests use recorded shapes). */
export type RestTransport = (request: SafeRequest) => Promise<JsonResponse>

export type RestConnectorOptions = {
  config: RestConfig
  /** Persisted on the connection; derived with `restCapabilities` when the mapping is saved. */
  capabilities?: ConnectorCapabilities
  policy?: EgressPolicy
  /** Test seam for DNS resolution. */
  resolve?: SafeRequest['resolve']
  /** Test seam replacing the hardened HTTP client; production never sets it. */
  transport?: RestTransport
  /** Server-configured OAuth clients that `oauth2` sources refresh through. */
  oauthClients?: OAuthClients
  /** Trusted preset-only fallback for legacy connections whose stored mapping predates new read-only resources.
   * Never overrides a customer's saved mapping and is never accepted from a request. */
  defaultFieldMaps?: Readonly<Record<string, EntityFieldMap>>
  /** Clock for OAuth token expiry when a request has none (probes); defaults to system time. */
  now?: () => Date
}

/** Where an `oauth2` source persists rotated tokens; absent in pre-activation probes. */
export type RestOAuthContext = {
  key: string
  store?: CredentialStore | undefined
  providerRequestGate?: ConnectorContext['providerRequestGate']
}

export const oauthContextOf = (ctx: ConnectorContext): RestOAuthContext => ({
  key: `${ctx.workspaceId}:${ctx.connectionId}`,
  store: ctx.credentialStore,
  providerRequestGate: ctx.providerRequestGate,
})

export type PageResult = { records: unknown[]; response: JsonResponse; next: PageState | null }

const DAY_MS = 86_400_000
/** Ad platforms restate recent days; a completed ad report scan re-reads this many days next time. */
export const AD_SPEND_RESTATEMENT_DAYS = 7
/** Rows of one TSV report response (the whole report arrives in one response). */
export const MAX_TSV_ROWS = MAX_RECORDS_PER_RESOURCE_SCAN

const nextDay = (day: string) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + DAY_MS).toISOString().slice(0, 10)

/** First and last calendar day of a `daily` window, in the configured offset. */
export function dailyBounds(
  resource: RestResource,
  since: string | undefined,
  now: Date,
  timezone?: string,
) {
  const window = syncWindow(resource, since, now)
  const last = formatInstant(window.now, 'date', timezone)
  const first = window.since ? formatInstant(window.since, 'date', timezone) : last
  return { first: first > last ? last : first, last }
}

/** The request window: since is clamped to the provider's maximum look-back. */
export function syncWindow(resource: RestResource, since: string | undefined, now: Date) {
  let from = since
  if (resource.maxLookbackDays) {
    const floor = new Date(now.getTime() - resource.maxLookbackDays * DAY_MS).toISOString()
    if (!from || from < floor) from = floor
  }
  return { since: from, now: now.toISOString() }
}

/**
 * Provider-driven paging URLs are untrusted response data. Resolve relative URLs against the
 * configured provider and reject anything that could move credentials to another origin.
 */
export function providerNextUrl(baseUrl: string, raw: unknown): URL | null {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string' || raw.length > MAX_PROVIDER_NEXT_URL)
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Provider returned an invalid next-page URL',
    )
  const base = new URL(baseUrl)
  let url: URL
  try {
    url = new URL(raw, base)
  } catch {
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Provider returned an invalid next-page URL',
    )
  }
  if (url.origin !== base.origin || url.username || url.password || url.hash)
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      'Provider next-page URL left its API origin',
    )
  return url
}

export function createRestClient(options: RestConnectorOptions) {
  const policy = options.policy ?? DEFAULT_EGRESS_POLICY
  const { config } = options
  const send: RestTransport = options.transport ?? safeGetJson
  // Exchanged access tokens live in this closure only: never persisted, never logged.
  let exchanged: { token: string; expiresAt: number; key: string } | null = null
  // Latest OAuth tokens per connection; the vault stays the source of truth.
  const oauthTokens = new Map<string, OAuthTokens>()

  const headersFor = (credentials: Readonly<Record<string, string>>, accessToken?: string) => {
    const statics = config.staticHeaders
    const hasAccept = Object.keys(statics).some((h) => h.toLowerCase() === 'accept')
    return {
      ...(hasAccept ? {} : { accept: 'application/json' }),
      'user-agent': `AERA-REST-Connector/${REST_CONNECTOR_VERSION}`,
      ...statics,
      ...authHeaders(config.auth, credentials, accessToken),
    }
  }

  const secretValues = (credentials: Readonly<Record<string, string>>) =>
    Object.fromEntries(SECRET_FIELDS.map((f) => [`secret:${f}`, credentials[f]]))

  async function call(input: Omit<SafeRequest, 'policy'>): Promise<JsonResponse> {
    try {
      return await send({
        ...input,
        policy,
        ...(options.resolve ? { resolve: options.resolve } : {}),
      })
    } catch (error) {
      throw connectorErrorFromHttp(error)
    }
  }

  async function accessToken(
    credentials: Readonly<Record<string, string>>,
    timeoutMs: number,
    refresh = false,
  ): Promise<string | undefined> {
    const auth = config.auth
    if (auth.kind !== 'token_exchange') return undefined
    const key = sha256(stableStringify(auth.fields.map((f) => credentials[f] ?? ''))).slice(0, 16)
    if (!refresh && exchanged && exchanged.key === key && exchanged.expiresAt > Date.now())
      return exchanged.token
    const url = new URL(config.baseUrl)
    url.pathname = `${url.pathname.replace(/\/$/, '')}${auth.path}`
    const response = await call({
      url,
      method: 'POST',
      body: JSON.stringify(renderTemplate(auth.body, secretValues(credentials))),
      headers: headersFor({}),
      timeoutMs,
    })
    if (response.status < 200 || response.status >= 300) {
      const error = httpStatusError(response)
      // 400/422 can indicate a request-shape error; 404/405 indicate a wrong
      // endpoint or method. None of these proves the user's password is wrong.
      // Only an explicit authentication refusal (401) is credential evidence.
      if (response.status === 404 || response.status === 405)
        throw new ConnectorError(
          'PROVIDER_SCHEMA_CHANGED',
          'Token endpoint path or method is unsupported',
        )
      throw error
    }
    const token = scalarString(readPath(response.body, auth.tokenPath))
    // eslint-disable-next-line no-control-regex
    if (!token || /[\u0000-\u001f\u007f]/.test(token))
      throw new ConnectorError(
        'PROVIDER_SCHEMA_CHANGED',
        'Token endpoint response has no usable access token',
      )
    exchanged = { token, key, expiresAt: Date.now() + auth.ttlSeconds * 1000 }
    return token
  }

  async function refreshOAuth(
    refreshToken: string,
    timeoutMs: number,
    clock: () => Date,
    tokenUrl?: string,
  ): Promise<OAuthTokens> {
    const auth = config.auth
    const client = auth.kind === 'oauth2' ? options.oauthClients?.[auth.client] : undefined
    const endpoint = client ? allowedOAuthTokenUrl(client, tokenUrl) : null
    if (!client || !endpoint)
      throw new ConnectorError('AUTH_EXPIRED', 'No OAuth client is configured for this source')
    const { params, headers: clientHeaders } = tokenRequestAuth(client, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    })
    const url = new URL(endpoint)
    const json = client.tokenRequest === 'json'
    const form = client.tokenRequest === 'form'
    if (!json && !form) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    const response = await call({
      url,
      ...(json ? { method: 'POST' as const, body: JSON.stringify(params) } : {}),
      ...(form
        ? {
            method: 'POST' as const,
            contentType: 'form' as const,
            body: new URLSearchParams(params).toString(),
          }
        : {}),
      headers: {
        accept: 'application/json',
        'user-agent': `AERA-REST-Connector/${REST_CONNECTOR_VERSION}`,
        ...clientHeaders,
      },
      timeoutMs,
    })
    if (response.status >= 500 || response.status === 429) throw httpStatusError(response)
    if (response.status !== 200)
      throw new ConnectorError('VALIDATION_FAILED', `Token endpoint HTTP ${response.status}`)
    return tokensFromResponse(response.body, clock(), refreshToken)
  }

  /** A usable OAuth access token; refreshed (once, serialised, persisted first) when stale. */
  async function oauthAccessToken(
    credentials: Readonly<Record<string, string>>,
    oauth: RestOAuthContext | undefined,
    timeoutMs: number,
    clock: () => Date,
    rejected?: string,
  ): Promise<string> {
    const key = oauth?.key ?? 'probe'
    const current = oauthTokens.get(key) ?? readOAuthTokens(credentials)
    if (!current) throw new ConnectorError('AUTH_INVALID', 'OAuth tokens are missing')
    const tokens = await usableOAuthTokens({
      key,
      current,
      store: oauth?.store,
      now: clock,
      ...(rejected ? { rejected } : {}),
      refresh: (refreshToken) =>
        refreshOAuth(refreshToken, timeoutMs, clock, credentials[OAUTH_FIELDS.tokenUrl]),
    })
    if (oauth) oauthTokens.set(key, tokens)
    return tokens.accessToken
  }

  async function request(
    resource: RestResource,
    credentials: Readonly<Record<string, string>>,
    page: PageState | null,
    since?: string,
    at?: Date,
    oauth?: RestOAuthContext,
  ): Promise<JsonResponse> {
    const auth = config.auth
    const now = at ?? options.now?.() ?? new Date()
    const window = syncWindow(resource, since, now)
    const format = resource.dateFormat ?? 'iso'
    const rendered = {
      since: window.since ? formatInstant(window.since, format, config.timezone) : '',
      now: formatInstant(window.now, format, config.timezone),
    }
    if (resource.window === 'daily') {
      // One day per request: both ends of the window are that day.
      const day = page?.day ?? dailyBounds(resource, since, now, config.timezone).first
      const at = `${day}T00:00:00.000Z`
      rendered.since = formatInstant(at, format)
      rendered.now = formatInstant(at, format)
    }
    const p = resource.pagination
    const nextPage =
      p.kind === 'next_url' && page?.nextUrl ? providerNextUrl(config.baseUrl, page.nextUrl) : null
    const followingProviderLink = nextPage !== null
    const url =
      nextPage ??
      resourceUrl(config, resource, {
        ...(auth.kind === 'path_secret' ? { pathSecret: credentials['token'] ?? '' } : {}),
        window: rendered,
      })
    const size = resource.pageSize
    const paging: Record<string, string | number | undefined> = { limit: size }
    if (p.kind === 'page') paging['page'] = page?.page ?? p.firstPage
    else if (p.kind === 'offset') paging['offset'] = page?.offset ?? p.firstOffset ?? 0
    else if (p.kind === 'cursor') paging['cursor'] = page?.cursor ?? p.firstCursor
    const inQuery =
      !followingProviderLink &&
      p.kind !== 'none' &&
      p.kind !== 'next_url' &&
      !('in' in p && p.in === 'body')
    // Initial request gets the sync window. Provider next-links already contain their complete query.
    if (
      !followingProviderLink &&
      (window.since || resource.window === 'daily') &&
      resource.updatedSinceParam
    )
      url.searchParams.set(resource.updatedSinceParam, rendered.since)
    if (inQuery) {
      if (p.kind === 'page') {
        url.searchParams.set(p.pageParam, String(paging['page']))
        if (p.sizeParam) url.searchParams.set(p.sizeParam, String(size))
      } else if (p.kind === 'offset') {
        url.searchParams.set(p.offsetParam, String(paging['offset']))
        if (p.limitParam) url.searchParams.set(p.limitParam, String(size))
      } else if (p.kind === 'cursor') {
        if (paging['cursor'] !== undefined)
          url.searchParams.set(p.cursorParam, String(paging['cursor']))
        if (p.sizeParam) url.searchParams.set(p.sizeParam, String(size))
      }
    }
    if (auth.kind === 'query_param')
      url.searchParams.set(auth.paramName, credentials['apiKey'] ?? '')
    const renderedBody =
      resource.method === 'POST'
        ? renderTemplate(resource.body ?? {}, {
            ...paging,
            ...(window.since ? { since: rendered.since } : {}),
            now: rendered.now,
            ...(auth.kind === 'body_template' ? secretValues(credentials) : {}),
          })
        : undefined
    const form = resource.bodyEncoding === 'form'
    const body =
      renderedBody === undefined
        ? undefined
        : form
          ? new URLSearchParams(
              Object.entries(renderedBody as Record<string, unknown>).map(([k, v]) => [
                k,
                v === null || v === undefined ? '' : String(v),
              ]),
            ).toString()
          : JSON.stringify(renderedBody)
    let oauthToken: string | undefined
    const attempt = async (refresh: boolean) => {
      let target = url
      let token: string | undefined
      if (auth.kind === 'oauth2') {
        oauthToken = await oauthAccessToken(
          credentials,
          oauth,
          resource.timeoutMs,
          () => at ?? options.now?.() ?? new Date(),
          refresh ? oauthToken : undefined,
        )
        token = oauthToken
        if (auth.paramName) {
          target = new URL(url)
          target.searchParams.set(auth.paramName, oauthToken)
        }
      } else token = await accessToken(credentials, resource.timeoutMs, refresh)
      const clientHeaders =
        auth.kind === 'oauth2' ? (options.oauthClients?.[auth.client]?.headers ?? {}) : {}
      const perform = () =>
        call({
          url: target,
          ...(resource.method === 'POST'
            ? {
                method: 'POST' as const,
                body: body ?? (form ? '' : '{}'),
                ...(form ? { contentType: 'form' as const } : {}),
              }
            : {}),
          ...(resource.responseFormat === 'tsv' ? { responseType: 'text' as const } : {}),
          headers: { ...headersFor(credentials, token), ...clientHeaders },
          timeoutMs: resource.timeoutMs,
        })
      // A workspace can contain hundreds of tables. The budget is per physical
      // Airtable base, not per table or per worker process.
      const table =
        config.template === 'airtable' && target.hostname === 'api.airtable.com'
          ? target.pathname.match(/^\/v0\/(app[A-Za-z0-9]{14})\/(tbl[A-Za-z0-9]{14})(?:\/.*)?$/)
          : null
      return table?.[1] && oauth?.providerRequestGate
        ? oauth.providerRequestGate(table[1], perform)
        : perform()
    }
    let response = await attempt(false)
    // An exchanged or OAuth token may expire early; one fresh token is tried before giving up.
    if (
      response.status === 401 &&
      (auth.kind === 'token_exchange' || (auth.kind === 'oauth2' && oauth?.store))
    )
      response = await attempt(true)
    if (response.status < 200 || response.status >= 300)
      throw config.template === 'yandex-direct'
        ? yandexDirectHttpError(response)
        : httpStatusError(response)
    const envelope = resource.errorEnvelope
    if (envelope) {
      const flag = scalarString(readPath(response.body, envelope.path))
      if (flag !== undefined && envelope.values.includes(flag)) {
        const status = Number(scalarString(readPath(response.body, envelope.statusPath)))
        throw httpStatusError({
          ...response,
          status: Number.isInteger(status) && status >= 400 && status <= 599 ? status : 400,
        })
      }
    }
    if (resource.retryOn?.statuses.includes(response.status)) {
      // The provider is still building the report: not data, ask again after the hinted delay.
      const hint = Number(response.headers[resource.retryOn.header ?? 'retry-after'])
      throw new ConnectorError('RATE_LIMITED', 'The provider is still preparing the report', {
        retryAfterSeconds:
          Number.isFinite(hint) && hint > 0 ? Math.min(3_600, Math.ceil(hint)) : 60,
      })
    }
    return response
  }

  function pageFrom(
    resource: RestResource,
    response: JsonResponse,
    page: PageState | null,
    lastDay?: string,
  ): PageResult {
    const tsv = resource.responseFormat === 'tsv'
    if (tsv && response.body !== null && typeof response.body !== 'string')
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'The report is not tab-separated text')
    // 204 No Content (or an empty body) is an empty page, not a schema change.
    const root =
      response.status === 204 || response.body === null
        ? []
        : tsv
          ? parseTsv(response.body as string, MAX_TSV_ROWS)
          : readPath(response.body, resource.responseRoot)
    if (!Array.isArray(root))
      throw new ConnectorError(
        'PROVIDER_SCHEMA_CHANGED',
        `No record array at "${resource.responseRoot || '(body)'}"`,
      )
    const p = resource.pagination
    const day = resource.window === 'daily' ? page?.day : undefined
    const limit = tsv ? MAX_TSV_ROWS : (resource.fixedPageSize ?? resource.pageSize * 2)
    const fetched = root
      .slice(0, limit)
      .map((r: unknown) =>
        day && r && typeof r === 'object' && !Array.isArray(r) ? { ...r, _day: day } : r,
      )
    const filter = resource.recordFilter
    const records = filter
      ? fetched.filter((r) => {
          const value = scalarString(readPath(r, filter.path))
          return value !== undefined && filter.values.includes(value)
        })
      : fetched
    let next: PageState | null = null
    const full = fetched.length >= resource.pageSize
    if (p.kind === 'page' && full) next = { page: (page?.page ?? p.firstPage) + 1 }
    else if (p.kind === 'offset' && full)
      next = { offset: (page?.offset ?? p.firstOffset ?? 0) + fetched.length }
    else if (p.kind === 'cursor') {
      const more = p.hasMorePath ? readPath(response.body, p.hasMorePath) : undefined
      const cursor = p.nextCursorPath
        ? scalarString(readPath(response.body, p.nextCursorPath))
        : scalarString(readPath(fetched[fetched.length - 1], p.nextCursorFromRecord ?? ''))
      if (
        more !== false &&
        more !== 'false' &&
        cursor &&
        cursor !== (page?.cursor ?? p.firstCursor) &&
        fetched.length > 0
      )
        next = { cursor }
    } else if (p.kind === 'next_url') {
      const nextUrl = providerNextUrl(config.baseUrl, readPath(response.body, p.nextUrlPath))
      if (nextUrl) {
        const normalized = nextUrl.toString()
        if (normalized !== page?.nextUrl) next = { nextUrl: normalized }
      }
    }
    if (day) {
      if (next) next = { ...next, day }
      else if (lastDay && day < lastDay) next = { day: nextDay(day) }
    }
    return { records, response, next }
  }

  async function fetchPage(
    resource: RestResource,
    credentials: Readonly<Record<string, string>>,
    page: PageState | null,
    since?: string,
    now?: Date,
    oauth?: RestOAuthContext,
  ): Promise<PageResult> {
    if (resource.window !== 'daily')
      return pageFrom(resource, await request(resource, credentials, page, since, now, oauth), page)
    const bounds = dailyBounds(
      resource,
      since,
      now ?? options.now?.() ?? new Date(),
      config.timezone,
    )
    const current = { ...(page ?? {}), day: page?.day ?? bounds.first }
    return pageFrom(
      resource,
      await request(resource, credentials, current, since, now, oauth),
      current,
      bounds.last,
    )
  }

  /** `true` when the account has the resource; errors and unexpected answers are thrown. */
  async function isAvailable(
    resource: RestResource,
    credentials: Readonly<Record<string, string>>,
    now?: Date,
    oauth?: RestOAuthContext,
  ): Promise<boolean> {
    const rule = resource.availability
    if (!rule) return true
    const response = await request(
      {
        key: resource.key,
        entityType: resource.entityType,
        path: rule.path,
        query: {},
        responseRoot: '',
        pagination: { kind: 'none' },
        pageSize: resource.pageSize,
        timeoutMs: resource.timeoutMs,
        idPath: resource.idPath,
      },
      credentials,
      null,
      undefined,
      now,
      oauth,
    )
    const value = scalarString(readPath(response.body, rule.valuePath))
    if (value !== undefined && rule.available.includes(value)) return true
    if (value !== undefined && rule.unavailable.includes(value)) return false
    throw new ConnectorError(
      'PROVIDER_SCHEMA_CHANGED',
      `Unexpected availability answer for resource "${resource.key}"`,
    )
  }

  return { request, pageFrom, fetchPage, headersFor, isAvailable }
}

/**
 * Universal REST connector: a user-described JSON API (GET only) mapped onto canonical
 * entities by the versioned mapping profile. No provider names, no code execution.
 */
export function createRestConnector(options: RestConnectorOptions): ConnectorDefinition {
  const { config } = options
  const capabilities = options.capabilities ?? restCapabilities(config)
  const byKey = new Map(config.resources.map((r) => [r.key, r]))
  const client = createRestClient(options)

  async function scan(
    ctx: ConnectorContext,
    cursor: string | null,
    useWatermarks: boolean,
  ): Promise<SyncBatch> {
    const state = decodeCursor(cursor)
    const events: RawConnectorEvent[] = []
    const warnings = new Set<string>()
    const unavailable: NonNullable<SyncBatch['unavailable']> = []
    const result = (nextCursor: string, hasMore: boolean): SyncBatch => ({
      events,
      nextCursor,
      hasMore,
      warnings: [...warnings],
      ...(unavailable.length ? { unavailable } : {}),
    })
    const mappingVersion = ctx.mapping?.version ?? 0
    for (let pages = 0; pages < MAX_PAGES_PER_BATCH; pages += 1) {
      const resource = config.resources[state.r]
      if (!resource) return result(JSON.stringify(fresh(state.hw)), false)
      const skip = (reason: 'switched_off' | 'access_denied') => {
        // Nothing is read, and the resource's last watermark is kept.
        warnings.add(reason === 'access_denied' ? 'RESOURCE_ACCESS_DENIED' : 'RESOURCE_UNAVAILABLE')
        unavailable.push({
          providerEntityType: resource.key,
          canonicalType: resource.entityType,
          ...(reason === 'access_denied' ? { reason } : {}),
        })
        delete state.pending[resource.key]
        state.r += 1
        state.seen = 0
      }
      const firstPage = state.page === null
      // Only a refusal for missing read rights on a resource declared skippable is softened.
      const deniedSkips = (error: unknown) =>
        firstPage &&
        (resource.onDenied === 'skip' || resource.availability?.onDenied === 'skip') &&
        isConnectorError(error) &&
        error.code === 'AUTH_SCOPE_MISSING'
      // A secondary skippable resource the provider refuses as a request (HTTP 4xx, not auth or
      // rate limit) is reported unavailable instead of failing the whole scan: one reference list
      // must not stop orders and payments from arriving. The first resource is never softened.
      const refusedSkips = (error: unknown) =>
        firstPage &&
        state.r > 0 &&
        (resource.onDenied === 'skip' || resource.availability?.onDenied === 'skip') &&
        isConnectorError(error) &&
        error.code === 'VALIDATION_FAILED'
      let available: boolean
      try {
        available =
          !firstPage ||
          (await client.isAvailable(resource, ctx.credentials, ctx.now(), oauthContextOf(ctx)))
      } catch (error) {
        if (refusedSkips(error)) {
          skip('switched_off')
          continue
        }
        if (!deniedSkips(error)) throw error
        skip('access_denied')
        continue
      }
      if (!available) {
        skip('switched_off')
        continue
      }
      const watermark = useWatermarks ? state.hw[resource.key] : undefined
      const since = watermark?.at ?? ctx.historyFrom
      let fetched: Awaited<ReturnType<typeof client.fetchPage>>
      try {
        fetched = await client.fetchPage(
          resource,
          ctx.credentials,
          state.page,
          since,
          ctx.now(),
          oauthContextOf(ctx),
        )
      } catch (error) {
        if (refusedSkips(error)) {
          skip('switched_off')
          continue
        }
        if (!deniedSkips(error)) throw error
        skip('access_denied')
        continue
      }
      const { records, next } = fetched
      const fieldMap =
        fieldMapFor(ctx.mapping, resource.key) ?? options.defaultFieldMaps?.[resource.key]
      const pending = state.pending[resource.key] ?? { at: '', ids: [] }
      for (const record of records) {
        const item = extractRecord(record, resource, fieldMap, config.timezone)
        if (!item.id) {
          warnings.add('RECORD_WITHOUT_EXTERNAL_ID')
          continue
        }
        const businessTime = item.createdAt ?? item.updatedAt
        if (
          businessTime &&
          businessTime < ctx.historyFrom &&
          (!item.updatedAt || item.updatedAt < ctx.historyFrom)
        ) {
          continue
        }
        if (item.updatedAt) {
          if (item.updatedAt > pending.at) {
            pending.at = item.updatedAt
            pending.ids = [item.id]
          } else if (item.updatedAt === pending.at && pending.ids.length < MAX_WATERMARK_IDS)
            pending.ids.push(item.id)
          if (
            watermark &&
            (item.updatedAt < watermark.at ||
              (item.updatedAt === watermark.at && watermark.ids.includes(item.id)))
          )
            continue
        }
        events.push({
          providerEntityType: resource.key,
          providerEntityId: item.id,
          eventType: 'snapshot',
          occurredAt: item.createdAt ?? item.updatedAt ?? ctx.now().toISOString(),
          // The mapping version is part of the version, so a confirmed mapping change
          // re-normalizes history on the next full scan instead of being deduplicated away.
          providerVersion: `m${mappingVersion}:${sha256(stableStringify(item.payload)).slice(0, 32)}`,
          payload: item.payload,
        })
      }
      state.pending[resource.key] = pending
      state.seen += records.length
      const limitReached = state.seen >= MAX_RECORDS_PER_RESOURCE_SCAN
      // The scan budget is a continuation boundary, NOT a reason to discard unread pages.
      // Keep the per-resource pending watermark and next-page cursor durable across jobs;
      // commit the watermark only after the resource is truly exhausted.
      if (limitReached && next) {
        warnings.add('RESOURCE_SCAN_CONTINUING')
        state.page = next
        state.seen = 0
        return result(JSON.stringify(state), true)
      }
      if (next) state.page = next
      else {
        if (!pending.at && resource.entityType === 'marketing_performance') {
          // Report rows carry no change time: the next scan re-reads the recent days, which
          // ad platforms still restate, instead of the whole history.
          const restate = ctx.now().getTime() - AD_SPEND_RESTATEMENT_DAYS * DAY_MS
          pending.at = new Date(restate).toISOString()
        }
        if (pending.at) state.hw[resource.key] = pending
        delete state.pending[resource.key]
        state.r += 1
        state.page = null
        state.seen = 0
      }
      if (events.length > 0 && state.r < config.resources.length)
        return result(JSON.stringify(state), true)
    }
    return result(JSON.stringify(state), state.r < config.resources.length)
  }

  const ref = (type: unknown, id: unknown): EntityRef | undefined =>
    typeof type === 'string' && typeof id === 'string'
      ? { providerEntityType: type, providerEntityId: id }
      : undefined

  return defineConnector({
    key: REST_CONNECTOR_KEY,
    displayName: 'REST API',
    version: REST_CONNECTOR_VERSION,
    categories: ['custom_api'],
    emits: [...new Set(config.resources.map((r) => r.entityType))] as CanonicalType[],
    authStrategy: { kind: 'static_token', fields: secretFieldsFor(config.auth) },
    capabilities,

    async testConnection(ctx) {
      const resource = config.resources[0]!
      try {
        await client.fetchPage(
          resource,
          ctx.credentials,
          null,
          ctx.historyFrom,
          ctx.now(),
          oauthContextOf(ctx),
        )
        return { ok: true, accountDescriptor: new URL(config.baseUrl).host, capabilities }
      } catch (error) {
        const e = connectorErrorFromHttp(error)
        return { ok: false, code: e.code, message: e.message }
      }
    },

    async startInitialSync(ctx) {
      return {
        cursor: null,
        historyFrom: ctx.historyFrom,
        resources: config.resources.map((r) => r.key),
      }
    },

    runIncrementalSync(ctx, cursor) {
      return scan(ctx, cursor, true)
    },

    reconcile(ctx, cursor) {
      return scan(ctx, cursor, false)
    },

    async getSchemaMetadata() {
      return {
        entities: config.resources.map((r) => ({
          providerEntityType: r.key,
          fields: [{ name: r.idPath, type: 'id' }],
        })),
      }
    },

    async normalize({ envelope, payload }): Promise<NormalizedEnvelope[]> {
      const resource = byKey.get(envelope.providerEntityType)
      if (!resource) return []
      const invalid = payload['invalid']
      if (Array.isArray(invalid) && invalid.length > 0)
        throw new ConnectorError(
          'MAPPING_INVALID',
          `Unparseable mapped fields: ${invalid.join(', ')}`,
        )
      const type: RestEntityType = resource.entityType
      const presentFields = Object.keys(payload).filter(
        (k) => payload[k] !== undefined && payload[k] !== null,
      )
      const amount =
        typeof payload['amount_minor'] === 'number' ? payload['amount_minor'] : undefined
      const currency = typeof payload['currency'] === 'string' ? payload['currency'] : undefined
      const money = amount !== undefined && currency ? { amountMinor: amount, currency } : undefined
      const status = typeof payload['status'] === 'string' ? payload['status'] : undefined
      const statusClass =
        typeof payload['status_class'] === 'string' ? { statusClass: payload['status_class'] } : {}
      const label = typeof payload['label'] === 'string' ? payload['label'] : undefined
      const customer = ref(payload['customer_type'], payload['customer_id'])
      const lead = ref(payload['lead_type'], payload['lead_id'])
      const outcome = ref(payload['outcome_type'], payload['outcome_id'])
      const crossReferences = Object.entries(payload)
        .filter(([k, v]) => k.startsWith('xref.') && typeof v === 'string')
        .map(([k, v]) => ({ field: k.slice(5), value: v as string }))

      switch (type) {
        case 'customer':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: { displayLabel: label ?? envelope.providerEntityId },
              crossReferences,
              presentFields,
            }),
          ]
        case 'lead':
          return [
            buildEnvelope(envelope, {
              canonicalType: 'lead',
              attributes: {},
              nativeStatus: status ?? '',
              relations: customer ? { customer } : {},
              crossReferences,
              presentFields,
            }),
          ]
        case 'opportunity':
        case 'booking':
        case 'order':
          return [
            buildEnvelope(envelope, {
              canonicalType: type,
              // The deal or order name as the source shows it (ADR-022); none means none.
              attributes: {
                ...(label ? { displayLabel: label } : {}),
                ...(money ? { expectedValue: money } : {}),
                ...statusClass,
              },
              nativeStatus: status ?? '',
              relations: { ...(customer ? { customer } : {}), ...(lead ? { lead } : {}) },
              crossReferences,
              presentFields,
            }),
          ]
        case 'payment': {
          if (!money)
            throw new ConnectorError('MAPPING_INVALID', 'Payment record has no amount or currency')
          const refund = payload['direction'] === 'refund'
          return [
            buildEnvelope(envelope, {
              canonicalType: 'payment',
              attributes: {
                ...(label ? { displayLabel: label } : {}),
                direction: refund ? 'refund' : 'incoming',
                amount: { amountMinor: Math.abs(money.amountMinor), currency: money.currency },
                confirmed: payload['confirmed'] === true,
              },
              operation:
                envelope.eventType === 'deleted'
                  ? 'deleted'
                  : refund
                    ? 'refunded'
                    : 'payment_recorded',
              relations: { ...(customer ? { customer } : {}), ...(outcome ? { outcome } : {}) },
              crossReferences,
              presentFields,
            }),
          ]
        }
        case 'communication': {
          const direction = payload['message_direction']
          if (direction !== 'incoming' && direction !== 'outgoing')
            throw new ConnectorError('MAPPING_INVALID', 'Message has no direction')
          // Metadata only: channel, direction, closed flag and links. No subject or body.
          return [
            buildEnvelope(envelope, {
              canonicalType: 'communication',
              attributes: {
                channel: 'email',
                messageDirection: direction,
                ...(direction === 'incoming' && payload['message_closed'] === true
                  ? { closedWithoutReply: true }
                  : {}),
              },
              relations: { ...(customer ? { customer } : {}), ...(outcome ? { outcome } : {}) },
              crossReferences,
              presentFields,
            }),
          ]
        }
        case 'marketing_performance': {
          const campaign = typeof payload['campaign_id'] === 'string' ? payload['campaign_id'] : ''
          // An analytics visit row has a day and traffic source, not an ad campaign.
          // Never relax the campaign invariant for advertising spend or empty rows.
          const websiteTraffic =
            !money &&
            (['sessions', 'active_users', 'views'] as const).some(
              (key) =>
                typeof payload[key] === 'number' &&
                Number.isSafeInteger(payload[key]) &&
                (payload[key] as number) >= 0,
            )
          if ((!campaign && !websiteTraffic) || (money && money.amountMinor < 0))
            throw new ConnectorError(
              'MAPPING_INVALID',
              'Marketing row has neither a campaign nor measured website traffic, or a negative cost',
            )
          const name = typeof payload['campaign_name'] === 'string' ? payload['campaign_name'] : ''
          const account =
            typeof payload['ad_account_id'] === 'string' ? payload['ad_account_id'] : ''
          const utm = Object.fromEntries(
            (['source', 'medium', 'campaign'] as const)
              .filter((k) => typeof payload[`utm_${k}`] === 'string')
              .map((k) => [k, payload[`utm_${k}`] as string]),
          )
          const counter = (key: string) =>
            typeof payload[key] === 'number' ? { [key]: payload[key] as number } : {}
          return [
            buildEnvelope(envelope, {
              canonicalType: 'marketing_performance',
              attributes: {
                // An ad report row covers one calendar day: the row's business date.
                periodStart: envelope.occurredAt.slice(0, 10),
                periodEnd: envelope.occurredAt.slice(0, 10),
                ...(campaign ? { campaignId: campaign } : {}),
                ...(name ? { campaignName: name } : {}),
                ...(account ? { adAccountId: account } : {}),
                ...(money ? { spend: money } : {}),
                ...counter('impressions'),
                ...counter('clicks'),
                ...counter('sessions'),
                // Payload keys are snake_case but canonical record attributes are camelCase.
                ...(typeof payload['active_users'] === 'number'
                  ? { activeUsers: payload['active_users'] }
                  : {}),
                ...counter('views'),
                ...(Object.keys(utm).length ? { utm } : {}),
              },
              presentFields,
            }),
          ]
        }
        case 'external_task':
          // An externally observed task must never masquerade as a sale or an
          // AERA-managed work item. Status stays native, not a funnel outcome.
          return [
            buildEnvelope(envelope, {
              canonicalType: 'external_task',
              attributes: { displayLabel: label ?? envelope.providerEntityId },
              ...(status ? { nativeStatus: status } : {}),
              crossReferences,
              presentFields,
            }),
          ]
        case 'product_or_service':
        case 'staff_member':
        case 'location':
          return [
            buildEnvelope(envelope, {
              canonicalType: type,
              attributes: { displayLabel: label ?? envelope.providerEntityId },
              presentFields,
            }),
          ]
      }
    },
  })
}
