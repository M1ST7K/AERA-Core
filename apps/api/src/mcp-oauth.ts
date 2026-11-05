import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  McpOAuthAuthorization,
  McpOAuthGrant,
  McpOAuthStore,
  WorkspaceApiKeyScope,
} from '@aera/db'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { API_KEY_SCOPES, digestApiKeySecret } from './api-keys'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { ConfigError } from './config'
import { RateLimiter } from './rate-limit'

/**
 * OAuth 2.1 authorization server for the read-only MCP endpoint, so ChatGPT, Claude and other
 * MCP clients connect through "Sign in with AERA" instead of a pasted workspace key.
 *
 * - Discovery: RFC 9728 protected-resource metadata + RFC 8414 server metadata.
 * - Clients register themselves (RFC 7591) and are public: PKCE S256, no client secret.
 * - The human decision happens on the AERA website: a workspace owner/admin picks the workspace
 *   and the read scopes. Tokens are bound to that one workspace, like a workspace key.
 * - Codes, access and refresh tokens are stored only as SHA-256 digests. Refresh tokens rotate;
 *   replaying a used refresh token or code revokes the whole connection.
 */

export type McpOAuthConfig = {
  /** Public API origin, e.g. https://api.aera-platform.ru (no path). */
  issuer: string
  /** Website page that shows the consent screen, e.g. https://aera-platform.ru/connect-ai. */
  consentUrl: string
  /** Optional exact OpenAI portal domain-ownership token, only from deployment environment. */
  openAiChallengeToken?: string
}

export const MCP_RESOURCE_PATH = '/v1/mcp'
const ACCESS_PREFIX = 'aera_oat_'
const REFRESH_PREFIX = 'aera_ort_'
const CODE_PREFIX = 'aera_oac_'
const REQUEST_TTL_MS = 10 * 60_000
const CODE_TTL_MS = 5 * 60_000
export const ACCESS_TTL_SECONDS = 60 * 60
const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000
const MAX_REDIRECT_URIS = 5
const SCOPE_SET = new Set<string>(API_KEY_SCOPES)
const PKCE = /^[A-Za-z0-9._~-]{43,128}$/
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/
const REQUEST_ID = /^[A-Za-z0-9_-]{20,64}$/
const GRANT_ID = /^[0-9a-f-]{36}$/i

export type McpOAuthPrincipal = {
  kind: 'oauth'
  id: string
  workspaceId: string
  userId: string
  clientId: string
  scopes: WorkspaceApiKeyScope[]
}

class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status: 400 | 401 = 400,
  ) {
    super(error)
  }
}

const secret = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`
const later = (at: Date, ms: number) => new Date(at.getTime() + ms).toISOString()

export function mcpResourceUrl(config: McpOAuthConfig): string {
  return `${config.issuer}${MCP_RESOURCE_PATH}`
}

export function mcpResourceMetadataUrl(config: McpOAuthConfig): string {
  return `${config.issuer}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`
}

/** Only https redirects, plus loopback http for local MCP clients (RFC 8252). */
export function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 512) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.hash || url.username || url.password) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

function parseScopes(raw: unknown): WorkspaceApiKeyScope[] {
  if (raw === undefined || raw === null || raw === '') return [...API_KEY_SCOPES]
  if (typeof raw !== 'string' || raw.length > 200)
    throw new OAuthError('invalid_scope', 'scope must be a space-separated list')
  const scopes = [...new Set(raw.split(' ').filter(Boolean))]
  if (scopes.length === 0 || scopes.some((scope) => !SCOPE_SET.has(scope)))
    throw new OAuthError('invalid_scope', `supported scopes: ${API_KEY_SCOPES.join(' ')}`)
  return scopes as WorkspaceApiKeyScope[]
}

function sameResource(config: McpOAuthConfig, raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  return raw.replace(/\/+$/, '') === mcpResourceUrl(config)
}

function verifierMatches(challenge: string, verifier: unknown): boolean {
  if (typeof verifier !== 'string' || !PKCE.test(verifier)) return false
  const computed = Buffer.from(createHash('sha256').update(verifier, 'ascii').digest('base64url'))
  const expected = Buffer.from(challenge)
  return computed.length === expected.length && timingSafeEqual(computed, expected)
}

function withParams(uri: string, params: Record<string, string | null>): string {
  const url = new URL(uri)
  for (const [key, value] of Object.entries(params))
    if (value !== null) url.searchParams.set(key, value)
  return url.toString()
}

export type McpOAuthDeps = {
  auth: AuthService
  tenants: TenantStore
  store: McpOAuthStore
  config: McpOAuthConfig
  now?: () => Date
}

export class McpOAuthService {
  private readonly now: () => Date

  constructor(
    private readonly store: McpOAuthStore,
    private readonly config: McpOAuthConfig,
    private readonly tenants: TenantStore,
    private readonly users: Pick<AuthService, 'isUserActive'>,
    now?: () => Date,
  ) {
    this.now = now ?? (() => new Date())
  }

  /**
   * Only an enabled account that is an active owner/admin of an active workspace may connect (or
   * keep connected) a client. A deleted/disabled account loses every connection it approved.
   */
  async canConnect(userId: string, workspaceId: string): Promise<boolean> {
    if (!(await this.users.isUserActive(userId))) return false
    const membership = (await this.tenants.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!membership || membership.status !== 'active') return false
    if (membership.role !== 'owner' && membership.role !== 'admin') return false
    const workspace = await (await this.tenants.forWorkspace(workspaceId)).getWorkspace()
    return (workspace.status ?? 'active') === 'active'
  }

  /** Resolves an MCP bearer access token. Any other token shape returns null. */
  async authenticate(token: string): Promise<McpOAuthPrincipal | null> {
    if (!token.startsWith(ACCESS_PREFIX) || token.length > 160) return null
    const at = this.now().toISOString()
    const grant = await this.store.findActiveGrantByAccess(digestApiKeySecret(token), at)
    if (!grant) return null
    if (grant.resource !== null && grant.resource !== mcpResourceUrl(this.config)) return null
    if (!(await this.canConnect(grant.userId, grant.workspaceId))) return null
    await this.store.touchGrant(grant.id, at)
    return {
      kind: 'oauth',
      id: grant.id,
      workspaceId: grant.workspaceId,
      userId: grant.userId,
      clientId: grant.clientId,
      scopes: grant.scopes,
    }
  }

  async register(body: Record<string, unknown>) {
    const uris = body['redirect_uris']
    if (
      !Array.isArray(uris) ||
      uris.length < 1 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every(validRedirectUri)
    )
      throw new OAuthError(
        'invalid_redirect_uri',
        'redirect_uris: 1-5 https URLs (http only for localhost), no fragment',
      )
    const method = body['token_endpoint_auth_method']
    if (method !== undefined && method !== 'none')
      throw new OAuthError(
        'invalid_client_metadata',
        'only public clients are supported: token_endpoint_auth_method "none" with PKCE',
      )
    const grants = body['grant_types']
    if (
      grants !== undefined &&
      (!Array.isArray(grants) ||
        grants.some((grant) => grant !== 'authorization_code' && grant !== 'refresh_token'))
    )
      throw new OAuthError('invalid_client_metadata', 'unsupported grant_types')
    const responses = body['response_types']
    if (
      responses !== undefined &&
      (!Array.isArray(responses) || responses.some((r) => r !== 'code'))
    )
      throw new OAuthError('invalid_client_metadata', 'unsupported response_types')
    const rawName = typeof body['client_name'] === 'string' ? body['client_name'] : ''
    const name =
      [...rawName]
        .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
        .join('')
        .trim()
        .slice(0, 100) || 'MCP client'
    const createdAt = this.now()
    const client = {
      id: `mcp_${randomBytes(18).toString('base64url')}`,
      name,
      redirectUris: [...new Set(uris as string[])],
      createdAt: createdAt.toISOString(),
    }
    await this.store.insertClient(client)
    return {
      client_id: client.id,
      client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: API_KEY_SCOPES.join(' '),
    }
  }

  /**
   * Validates the client request. A bad client or redirect URI is shown as an error page (never
   * redirected, RFC 6749 §4.1.2.1); other problems go back to the client as `error=`.
   */
  async authorize(
    query: Record<string, string | undefined>,
  ): Promise<{ redirect: string } | { error: string }> {
    const client = query['client_id'] ? await this.store.getClient(query['client_id']) : null
    if (!client) return { error: 'unknown_client' }
    const redirectUri =
      query['redirect_uri'] ??
      (client.redirectUris.length === 1 ? client.redirectUris[0] : undefined)
    if (!redirectUri || !client.redirectUris.includes(redirectUri))
      return { error: 'redirect_uri_mismatch' }
    const state = query['state'] ?? null
    const fail = (error: string, description: string) => ({
      redirect: withParams(redirectUri, {
        error,
        error_description: description,
        state,
        iss: this.config.issuer,
      }),
    })
    if (state !== null && state.length > 512) return fail('invalid_request', 'state is too long')
    if (query['response_type'] !== 'code')
      return fail('unsupported_response_type', 'response_type must be code')
    if (query['code_challenge_method'] !== 'S256' || !CHALLENGE.test(query['code_challenge'] ?? ''))
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required')
    if (query['resource'] !== undefined && !sameResource(this.config, query['resource']))
      return fail('invalid_target', `resource must be ${mcpResourceUrl(this.config)}`)
    let requestedScopes: WorkspaceApiKeyScope[]
    try {
      requestedScopes = parseScopes(query['scope'])
    } catch (error) {
      return fail('invalid_scope', (error as OAuthError).description)
    }
    const at = this.now()
    const request: McpOAuthAuthorization = {
      id: randomBytes(24).toString('base64url'),
      clientId: client.id,
      redirectUri,
      state,
      codeChallenge: query['code_challenge']!,
      requestedScopes,
      resource: query['resource'] !== undefined ? mcpResourceUrl(this.config) : null,
      createdAt: at.toISOString(),
      expiresAt: later(at, REQUEST_TTL_MS),
      decision: null,
      decidedAt: null,
      userId: null,
      workspaceId: null,
      scopes: null,
      codeDigest: null,
      codeExpiresAt: null,
      codeUsedAt: null,
      grantId: null,
    }
    await this.store.insertAuthorization(request)
    return { redirect: withParams(this.config.consentUrl, { request: request.id }) }
  }

  private async pending(id: string) {
    if (!REQUEST_ID.test(id)) throw new HttpError(404, 'OAUTH_REQUEST_NOT_FOUND', 'errors.notFound')
    const request = await this.store.getAuthorization(id)
    if (!request) throw new HttpError(404, 'OAUTH_REQUEST_NOT_FOUND', 'errors.notFound')
    if (request.decision !== null || request.expiresAt <= this.now().toISOString())
      throw new HttpError(410, 'OAUTH_REQUEST_EXPIRED', 'errors.oauthRequestExpired')
    const client = await this.store.getClient(request.clientId)
    if (!client) throw new HttpError(404, 'OAUTH_REQUEST_NOT_FOUND', 'errors.notFound')
    return { request, client }
  }

  /** What the consent screen shows: who asks, where the user returns, what can be read. */
  async describe(id: string, userId: string) {
    const { request, client } = await this.pending(id)
    const workspaces = []
    for (const membership of await this.tenants.listMemberships(userId)) {
      if (membership.status !== 'active') continue
      if (membership.role !== 'owner' && membership.role !== 'admin') continue
      const workspace = await (
        await this.tenants.forWorkspace(membership.workspaceId)
      ).getWorkspace()
      if ((workspace.status ?? 'active') !== 'active') continue
      workspaces.push({ id: workspace.id, name: workspace.name })
    }
    return {
      requestId: request.id,
      client: { id: client.id, name: client.name },
      redirectHost: new URL(request.redirectUri).host,
      scopes: request.requestedScopes,
      expiresAt: request.expiresAt,
      workspaces,
    }
  }

  async decide(
    id: string,
    userId: string,
    body: { approve: boolean; workspaceId?: string; scopes?: unknown },
  ): Promise<{ redirectTo: string; grantedScopes?: WorkspaceApiKeyScope[]; workspaceId?: string }> {
    const { request } = await this.pending(id)
    const decidedAt = this.now()
    const back = (params: Record<string, string | null>) =>
      withParams(request.redirectUri, { ...params, state: request.state, iss: this.config.issuer })

    if (!body.approve) {
      const ok = await this.store.decideAuthorization(id, {
        decision: 'denied',
        decidedAt: decidedAt.toISOString(),
        userId,
      })
      if (!ok) throw new HttpError(410, 'OAUTH_REQUEST_EXPIRED', 'errors.oauthRequestExpired')
      return {
        redirectTo: back({ error: 'access_denied', error_description: 'The user denied access' }),
      }
    }

    const workspaceId = body.workspaceId
    if (!workspaceId || !(await this.canConnect(userId, workspaceId)))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const scopes = Array.isArray(body.scopes)
      ? [...new Set(body.scopes)]
      : [...request.requestedScopes]
    if (
      scopes.length < 1 ||
      scopes.some(
        (scope) =>
          typeof scope !== 'string' ||
          !request.requestedScopes.includes(scope as WorkspaceApiKeyScope),
      )
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { scopes: 'INVALID' })

    const code = secret(CODE_PREFIX)
    const ok = await this.store.decideAuthorization(id, {
      decision: 'approved',
      decidedAt: decidedAt.toISOString(),
      userId,
      workspaceId,
      scopes: scopes as WorkspaceApiKeyScope[],
      codeDigest: digestApiKeySecret(code),
      codeExpiresAt: later(decidedAt, CODE_TTL_MS),
    })
    if (!ok) throw new HttpError(410, 'OAUTH_REQUEST_EXPIRED', 'errors.oauthRequestExpired')
    return {
      redirectTo: back({ code }),
      grantedScopes: scopes as WorkspaceApiKeyScope[],
      workspaceId,
    }
  }

  private tokenResponse(grant: Pick<McpOAuthGrant, 'scopes'>, access: string, refresh: string) {
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SECONDS,
      refresh_token: refresh,
      scope: grant.scopes.join(' '),
    }
  }

  async token(form: Record<string, unknown>) {
    const grantType = form['grant_type']
    if (grantType === 'authorization_code') return this.exchangeCode(form)
    if (grantType === 'refresh_token') return this.refresh(form)
    throw new OAuthError('unsupported_grant_type', 'use authorization_code or refresh_token')
  }

  private async exchangeCode(form: Record<string, unknown>) {
    const code = form['code']
    const clientId = form['client_id']
    if (typeof code !== 'string' || !code.startsWith(CODE_PREFIX) || code.length > 160)
      throw new OAuthError('invalid_grant', 'invalid authorization code')
    if (typeof clientId !== 'string')
      throw new OAuthError('invalid_request', 'client_id is required')
    const request = await this.store.findAuthorizationByCode(digestApiKeySecret(code))
    const at = this.now()
    if (
      !request ||
      request.decision !== 'approved' ||
      request.clientId !== clientId ||
      !request.workspaceId ||
      !request.userId ||
      !request.scopes ||
      !request.codeExpiresAt
    )
      throw new OAuthError('invalid_grant', 'invalid authorization code')
    if (request.codeUsedAt !== null) {
      // RFC 6749 §4.1.2: a replayed code revokes what it already issued.
      if (request.grantId) await this.store.revokeGrant(request.grantId, at.toISOString())
      throw new OAuthError('invalid_grant', 'authorization code already used')
    }
    if (request.codeExpiresAt <= at.toISOString())
      throw new OAuthError('invalid_grant', 'authorization code expired')
    if (form['redirect_uri'] !== undefined && form['redirect_uri'] !== request.redirectUri)
      throw new OAuthError('invalid_grant', 'redirect_uri does not match')
    if (!verifierMatches(request.codeChallenge, form['code_verifier']))
      throw new OAuthError('invalid_grant', 'PKCE verification failed')
    if (form['resource'] !== undefined && !sameResource(this.config, form['resource']))
      throw new OAuthError('invalid_target', `resource must be ${mcpResourceUrl(this.config)}`)
    if (!(await this.canConnect(request.userId, request.workspaceId)))
      throw new OAuthError(
        'invalid_grant',
        'the approving user can no longer connect this workspace',
      )

    const grantId = randomUUID()
    const access = secret(ACCESS_PREFIX)
    const refresh = secret(REFRESH_PREFIX)
    const grant: McpOAuthGrant = {
      id: grantId,
      clientId: request.clientId,
      workspaceId: request.workspaceId,
      userId: request.userId,
      scopes: request.scopes,
      resource:
        request.resource ?? (form['resource'] !== undefined ? mcpResourceUrl(this.config) : null),
      accessDigest: digestApiKeySecret(access),
      accessExpiresAt: later(at, ACCESS_TTL_SECONDS * 1000),
      refreshDigest: digestApiKeySecret(refresh),
      refreshExpiresAt: later(at, REFRESH_TTL_MS),
      createdAt: at.toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    }
    // Consuming the code and creating the grant is one atomic step, so a concurrent replay always
    // finds the grant it has to revoke.
    if (!(await this.store.consumeCodeIssuingGrant(request.id, at.toISOString(), grant))) {
      const winner = await this.store.findAuthorizationByCode(request.codeDigest ?? '')
      if (winner?.grantId) await this.store.revokeGrant(winner.grantId, at.toISOString())
      throw new OAuthError('invalid_grant', 'authorization code already used')
    }
    return { response: this.tokenResponse(grant, access, refresh), grant }
  }

  private async refresh(form: Record<string, unknown>) {
    const token = form['refresh_token']
    const clientId = form['client_id']
    if (typeof token !== 'string' || !token.startsWith(REFRESH_PREFIX) || token.length > 160)
      throw new OAuthError('invalid_grant', 'invalid refresh token')
    if (typeof clientId !== 'string')
      throw new OAuthError('invalid_request', 'client_id is required')
    const digest = digestApiKeySecret(token)
    const found = await this.store.findGrantByRefresh(digest)
    const at = this.now()
    if (!found || found.grant.clientId !== clientId)
      throw new OAuthError('invalid_grant', 'invalid refresh token')
    const { grant, current } = found
    if (!current) {
      // A rotated-out refresh token came back: someone else holds a copy. Cut the connection.
      await this.store.revokeGrant(grant.id, at.toISOString())
      throw new OAuthError('invalid_grant', 'refresh token already used; connection revoked')
    }
    if (grant.revokedAt !== null || grant.refreshExpiresAt <= at.toISOString())
      throw new OAuthError('invalid_grant', 'refresh token expired or revoked')
    if (form['resource'] !== undefined && !sameResource(this.config, form['resource']))
      throw new OAuthError('invalid_target', `resource must be ${mcpResourceUrl(this.config)}`)
    let scopes = grant.scopes
    if (form['scope'] !== undefined) {
      const asked = parseScopes(form['scope'])
      if (asked.some((scope) => !grant.scopes.includes(scope)))
        throw new OAuthError('invalid_scope', 'cannot widen the granted scopes')
      scopes = asked
    }
    if (!(await this.canConnect(grant.userId, grant.workspaceId))) {
      await this.store.revokeGrant(grant.id, at.toISOString())
      throw new OAuthError(
        'invalid_grant',
        'the approving user can no longer connect this workspace',
      )
    }
    const access = secret(ACCESS_PREFIX)
    const refresh = secret(REFRESH_PREFIX)
    const rotated = await this.store.rotateGrant(
      grant.id,
      digest,
      {
        accessDigest: digestApiKeySecret(access),
        accessExpiresAt: later(at, ACCESS_TTL_SECONDS * 1000),
        refreshDigest: digestApiKeySecret(refresh),
        refreshExpiresAt: later(at, REFRESH_TTL_MS),
        scopes,
      },
      at.toISOString(),
    )
    if (!rotated) {
      // Lost a race with another use of the same refresh token: that is reuse too.
      await this.store.revokeGrant(grant.id, at.toISOString())
      throw new OAuthError('invalid_grant', 'refresh token already used; connection revoked')
    }
    return { response: this.tokenResponse({ scopes }, access, refresh), grant }
  }

  /** RFC 7009: always 200; an access or refresh token ends the whole connection. */
  async revoke(token: unknown, clientId: unknown): Promise<void> {
    if (typeof token !== 'string' || token.length > 160) return
    const at = this.now().toISOString()
    const digest = digestApiKeySecret(token)
    let grant: McpOAuthGrant | null = null
    if (token.startsWith(ACCESS_PREFIX))
      grant = await this.store.findActiveGrantByAccess(digest, at)
    else if (token.startsWith(REFRESH_PREFIX)) {
      const found = await this.store.findGrantByRefresh(digest)
      grant = found?.current ? found.grant : null
    }
    if (grant && (typeof clientId !== 'string' || grant.clientId === clientId))
      await this.store.revokeGrant(grant.id, at)
  }
}

function oauthJson(c: Context<Env>, error: OAuthError) {
  return c.json({ error: error.error, error_description: error.description }, error.status, {
    'cache-control': 'no-store',
  })
}

async function formOrJson(c: Context<Env>): Promise<Record<string, unknown>> {
  const type = c.req.header('content-type') ?? ''
  if (type.includes('application/json')) {
    const body: unknown = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new OAuthError('invalid_request', 'malformed body')
    return body as Record<string, unknown>
  }
  const form = await c.req.parseBody().catch(() => null)
  if (!form) throw new OAuthError('invalid_request', 'malformed body')
  return Object.fromEntries(
    Object.entries(form).filter(([, value]) => typeof value === 'string'),
  ) as Record<string, unknown>
}

function callerIp(c: Context<Env>): string {
  return (
    c.req.header('x-real-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'unknown'
  )
}

function errorPage(code: string): string {
  const text =
    code === 'unknown_client'
      ? 'Это приложение не зарегистрировано в AERA. Подключите AERA заново из ChatGPT или Claude.'
      : code === 'slow_down'
        ? 'Слишком много попыток подключения. Подождите несколько минут и попробуйте снова.'
        : 'Адрес возврата не совпадает с адресом, который приложение указало при регистрации.'
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AERA</title></head><body style="font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;line-height:1.5"><h1 style="font-size:1.25rem">Не получилось подключить приложение</h1><p>${text}</p></body></html>`
}

export function registerMcpOAuthRoutes(app: Hono<Env>, deps: McpOAuthDeps): McpOAuthService {
  const now = deps.now ?? (() => new Date())
  const service = new McpOAuthService(deps.store, deps.config, deps.tenants, deps.auth, now)
  const registrations = new RateLimiter(now, 20, 60 * 60_000)
  const tokens = new RateLimiter(now, 120, 60_000)
  // Each authorize call stores a pending request, so unauthenticated callers are limited per IP
  // and per client before anything is written.
  const authorizeByIp = new RateLimiter(now, 30, 10 * 60_000)
  const authorizeByClient = new RateLimiter(now, 120, 10 * 60_000)

  app.post('/oauth/mcp/register', async (c) => {
    if (!registrations.allow(callerIp(c)))
      return c.json({ error: 'slow_down', error_description: 'too many registrations' }, 429)
    try {
      const body: unknown = await c.req.json().catch(() => null)
      if (!body || typeof body !== 'object' || Array.isArray(body))
        throw new OAuthError('invalid_client_metadata', 'JSON body required')
      return c.json(await service.register(body as Record<string, unknown>), 201, {
        'cache-control': 'no-store',
      })
    } catch (error) {
      if (error instanceof OAuthError) return oauthJson(c, error)
      throw error
    }
  })

  app.get('/oauth/mcp/authorize', async (c) => {
    const clientKey = String(c.req.query('client_id') ?? '').slice(0, 64)
    if (!authorizeByIp.allow(callerIp(c)) || !authorizeByClient.allow(`client:${clientKey}`))
      return c.html(errorPage('slow_down'), 429, {
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'retry-after': '600',
      })
    const result = await service.authorize(c.req.query())
    if ('error' in result)
      return c.html(errorPage(result.error), 400, {
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      })
    return c.redirect(result.redirect, 302)
  })

  app.post('/oauth/mcp/token', async (c) => {
    if (!tokens.allow(callerIp(c)))
      return c.json({ error: 'slow_down', error_description: 'too many requests' }, 429)
    try {
      const { response } = await service.token(await formOrJson(c))
      return c.json(response, 200, { 'cache-control': 'no-store', pragma: 'no-cache' })
    } catch (error) {
      if (error instanceof OAuthError) return oauthJson(c, error)
      throw error
    }
  })

  app.post('/oauth/mcp/revoke', async (c) => {
    try {
      const form = await formOrJson(c)
      await service.revoke(form['token'], form['client_id'])
    } catch (error) {
      if (!(error instanceof OAuthError)) throw error
    }
    return c.body(null, 200)
  })

  const requireUser = async (c: Context<Env>) =>
    (await deps.auth.resolveAccess(bearer(c.req.header('authorization')))).userId

  app.get('/oauth/mcp/requests/:requestId', async (c) => {
    const userId = await requireUser(c)
    return c.json(await service.describe(c.req.param('requestId'), userId), 200, {
      'cache-control': 'no-store',
    })
  })

  app.post('/oauth/mcp/requests/:requestId/decision', async (c) => {
    const userId = await requireUser(c)
    const body = await jsonObject(c)
    const decision = body['decision']
    if (decision !== 'approve' && decision !== 'deny')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { decision: 'INVALID' })
    const workspaceId = typeof body['workspaceId'] === 'string' ? body['workspaceId'] : undefined
    const result = await service.decide(c.req.param('requestId'), userId, {
      approve: decision === 'approve',
      ...(workspaceId ? { workspaceId } : {}),
      scopes: body['scopes'],
    })
    if (result.workspaceId) {
      const repo = await deps.tenants.forWorkspace(result.workspaceId)
      await repo.appendAudit({
        id: `audit_${randomUUID()}`,
        actorId: userId,
        action: 'mcp_oauth.approved',
        targetType: 'mcp_oauth_request',
        targetId: c.req.param('requestId'),
        at: now().toISOString(),
        details: { scopes: (result.grantedScopes ?? []).join(',') },
      })
    }
    return c.json({ redirectTo: result.redirectTo }, 200, { 'cache-control': 'no-store' })
  })

  const manage = async (c: Context<Env>) => {
    const userId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId') ?? ''
    if (!(await service.canConnect(userId, workspaceId)))
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, workspaceId }
  }

  app.get('/workspaces/:workspaceId/ai-connections', async (c) => {
    const { workspaceId } = await manage(c)
    const items = (await deps.store.listActiveGrants(workspaceId)).map((grant) => ({
      id: grant.id,
      clientName: grant.clientName,
      scopes: grant.scopes,
      connectedBy: grant.userId,
      createdAt: grant.createdAt,
      lastUsedAt: grant.lastUsedAt,
    }))
    return c.json({ workspaceId, items })
  })

  app.delete('/workspaces/:workspaceId/ai-connections/:grantId', async (c) => {
    const { userId, workspaceId } = await manage(c)
    const grantId = c.req.param('grantId')
    if (!GRANT_ID.test(grantId))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { grantId: 'INVALID' })
    if (!(await deps.store.revokeWorkspaceGrant(workspaceId, grantId, now().toISOString())))
      throw new HttpError(404, 'AI_CONNECTION_NOT_FOUND', 'errors.notFound')
    const repo = await deps.tenants.forWorkspace(workspaceId)
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: userId,
      action: 'mcp_oauth.revoked',
      targetType: 'mcp_oauth_grant',
      targetId: grantId,
      at: now().toISOString(),
      details: {},
    })
    return c.body(null, 204)
  })

  return service
}

/**
 * The discovery documents live at the origin root (outside `/v1`), so the server answers them
 * before handing the request to the versioned app. Returns null for any other path.
 */
export function mcpOAuthWellKnown(config: McpOAuthConfig): (request: Request) => Response | null {
  const scopes = [...API_KEY_SCOPES]
  const resourceMetadata = {
    resource: mcpResourceUrl(config),
    authorization_servers: [config.issuer],
    scopes_supported: scopes,
    bearer_methods_supported: ['header'],
    resource_name: 'AERA',
  }
  const serverMetadata = {
    issuer: config.issuer,
    authorization_endpoint: `${config.issuer}/v1/oauth/mcp/authorize`,
    token_endpoint: `${config.issuer}/v1/oauth/mcp/token`,
    registration_endpoint: `${config.issuer}/v1/oauth/mcp/register`,
    revocation_endpoint: `${config.issuer}/v1/oauth/mcp/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: scopes,
    authorization_response_iss_parameter_supported: true,
  }
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
        'cache-control': 'public, max-age=300',
      },
    })
  return (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return null
    const path = new URL(request.url).pathname
    // Domain ownership is verified with a portal-issued token, never a committed placeholder.
    if (path === '/.well-known/openai-apps-challenge' && config.openAiChallengeToken)
      return new Response(request.method === 'HEAD' ? null : config.openAiChallengeToken, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    if (
      path === '/.well-known/oauth-protected-resource' ||
      path === `/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`
    )
      return json(resourceMetadata)
    if (
      path === '/.well-known/oauth-authorization-server' ||
      path === `/.well-known/oauth-authorization-server${MCP_RESOURCE_PATH}`
    )
      return json(serverMetadata)
    return null
  }
}

/**
 * Sign-in through AERA for MCP is on only when both public URLs are set. One without the other is a
 * misconfiguration and stops the server rather than advertising a broken flow.
 */
export function loadMcpOAuthConfig(
  env: Record<string, string | undefined>,
  production: boolean,
): McpOAuthConfig | undefined {
  const issuerRaw = env['AERA_MCP_OAUTH_ISSUER']?.trim() ?? ''
  const consentRaw = env['AERA_MCP_OAUTH_CONSENT_URL']?.trim() ?? ''
  if (!issuerRaw && !consentRaw) return undefined
  if (!issuerRaw || !consentRaw)
    throw new ConfigError('AERA_MCP_OAUTH_ISSUER and AERA_MCP_OAUTH_CONSENT_URL go together')
  const parse = (name: string, raw: string) => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      throw new ConfigError(`${name} must be an absolute URL`)
    }
    if (production && url.protocol !== 'https:')
      throw new ConfigError(`${name} must use https in production`)
    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw new ConfigError(`${name} must be an http(s) URL`)
    return url
  }
  const issuer = parse('AERA_MCP_OAUTH_ISSUER', issuerRaw)
  if ((issuer.pathname !== '/' && issuer.pathname !== '') || issuer.search || issuer.hash)
    throw new ConfigError('AERA_MCP_OAUTH_ISSUER must be an origin without a path')
  const consent = parse('AERA_MCP_OAUTH_CONSENT_URL', consentRaw)
  if (consent.search || consent.hash)
    throw new ConfigError('AERA_MCP_OAUTH_CONSENT_URL must not carry a query or fragment')
  const challengeToken = env['AERA_OPENAI_DOMAIN_CHALLENGE_TOKEN'] || undefined
  if (
    challengeToken &&
    (challengeToken.length > 1024 ||
      [...challengeToken].some((character) => {
        const code = character.charCodeAt(0)
        return code < 33 || code > 126
      }))
  )
    throw new ConfigError(
      'AERA_OPENAI_DOMAIN_CHALLENGE_TOKEN must be printable ASCII with no spaces or line breaks',
    )
  return {
    issuer: issuer.origin,
    consentUrl: consent.toString(),
    ...(challengeToken ? { openAiChallengeToken: challengeToken } : {}),
  }
}
