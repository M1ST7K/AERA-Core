import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  amoAuthorizeUrl,
  amoClientFor,
  exchangeAmoCode,
  fetchAmoAccount,
  fetchAmoPipelines,
  fetchTransport,
  parseAmoReferer,
} from '@aera/connector-amocrm'
import {
  compileOAuthPreset,
  CONNECTION_CATEGORY,
  PresetError,
  presetById,
  type ApiPreset,
} from '@aera/connector-presets'
import {
  DraftError,
  restCapabilities,
  RestHttpError,
  safeGetJson,
  validateRestDraft,
} from '@aera/connector-rest'
import {
  isConnectorError,
  oauthCredentials,
  tokensFromResponse,
  type OAuthClientConfig,
  type OAuthTokens,
} from '@aera/connector-sdk'
import type {
  ActivatedSourceDto,
  OAuthCompletedDto,
  OAuthProvidersDto,
  OAuthStartDto,
} from '@aera/contracts'
import {
  assertCanAddBusinessConnection,
  connectionKindFor,
  EntitlementError,
  workspaceRoleHasPermission,
  type ConnectionCategory,
} from '@aera/domain'
import {
  OAUTH_PROVIDER_IDS,
  oauthProviderSpec,
  type OAuthProviderId,
} from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { createAmoSource, type AmoRouteDeps } from './amocrm'
import { HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'
import { activateRestSource, assertDraftValid, type SourceRouteDeps } from './sources'

/**
 * OAuth consent connect (ADR-017): start → provider consent page → the website's callback →
 * complete. Tokens are exchanged and stored here, server-side, in the credential vault only;
 * they are never logged or returned.
 */

export type OAuthRuntimeConfig = {
  /** HMAC key of `state`; at least 32 characters. */
  stateSecret: string
  clients: Partial<Record<OAuthProviderId, OAuthClientConfig>>
}

export const OAUTH_STATE_TTL_MS = 10 * 60_000
/** The catalog preset whose template an OAuth-connected Bitrix24 portal runs on. */
const BITRIX24_PRESET = 'bitrix24'
/** Providers with their own consent and exchange; every other one uses the generic flow. */
const SPECIAL: ReadonlySet<OAuthProviderId> = new Set(['amocrm', 'bitrix24'])

/** The catalog preset an OAuth provider connects (ids are equal by contract), on `oauth2`. */
function oauthPreset(provider: OAuthProviderId): ApiPreset | undefined {
  const preset = presetById(provider)
  return preset?.method === 'api' && preset.oauth ? preset : undefined
}

/** Non-secret preset inputs the site sends as `values` to /start (generic providers only). */
function oauthFields(provider: OAuthProviderId): string[] {
  if (SPECIAL.has(provider)) return []
  return (oauthPreset(provider)?.fields ?? []).filter((f) => !f.secret).map((f) => f.key)
}

export type OAuthState = {
  v: 1
  p: OAuthProviderId
  w: string
  u: string
  portal?: string
  /** Non-secret preset values given at start (generic providers). */
  vals?: Record<string, string>
  n: string
  /** Expiry, unix milliseconds. */
  exp: number
}

const mac = (payload: string, secret: string) =>
  createHmac('sha256', secret).update(payload).digest('base64url')

export function signOAuthState(state: OAuthState, secret: string): string {
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url')
  return `${payload}.${mac(payload, secret)}`
}

const invalidState = () => new HttpError(400, 'OAUTH_STATE_INVALID', 'errors.oauthStateInvalid')

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Verifies the signature (constant time) before reading anything, then the expiry. */
export function verifyOAuthState(token: string, secret: string, now: Date): OAuthState {
  const [payload, signature, extra] = token.split('.')
  if (!payload || !signature || extra !== undefined || token.length > 2_048) throw invalidState()
  if (!safeEqual(signature, mac(payload, secret))) throw invalidState()
  let state: OAuthState
  try {
    state = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as OAuthState
  } catch {
    throw invalidState()
  }
  if (
    state?.v !== 1 ||
    !OAUTH_PROVIDER_IDS.includes(state.p) ||
    typeof state.w !== 'string' ||
    typeof state.u !== 'string' ||
    typeof state.n !== 'string' ||
    typeof state.exp !== 'number' ||
    (state.vals !== undefined &&
      (typeof state.vals !== 'object' ||
        state.vals === null ||
        Object.values(state.vals).some((v) => typeof v !== 'string')))
  )
    throw invalidState()
  if (state.exp <= now.getTime())
    throw new HttpError(400, 'OAUTH_STATE_EXPIRED', 'errors.oauthStateExpired')
  return state
}

/**
 * Nonces already completed, remembered until their state expires. Kept in process memory:
 * enough for one API instance; with several instances a replayed callback could reach
 * another one, where the provider still refuses the already-used authorization code.
 */
export class UsedNonces {
  private readonly used = new Map<string, number>()
  consume(nonce: string, exp: number, now: Date): boolean {
    const at = now.getTime()
    for (const [n, until] of this.used) if (until <= at) this.used.delete(n)
    if (this.used.has(nonce)) return false
    this.used.set(nonce, exp)
    return true
  }
}

/** Cloud Bitrix24 portals: `{name}.bitrix24.{zone}`. Never a URL, port, path or IP. */
const BITRIX_PORTAL =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.bitrix24\.(?:ru|by|kz|ua|com|de|es|eu|fr|it|pl|uk|in|jp|cn|vn|id|mx|co|com\.br|com\.tr)$/

export function parseBitrixPortal(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 255) return null
  const host = input
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/$/, '')
  return BITRIX_PORTAL.test(host) ? host : null
}

export type OAuthRouteDeps = SourceRouteDeps &
  Pick<AmoRouteDeps, 'amoTransport' | 'amoOAuth'> & {
    requireUser: (c: Context<Env>) => Promise<string>
    /**
     * Commercial write authority for the workspace recovered from signed OAuth state. Optional
     * only for composition compatibility; completion fails closed when it is not supplied.
     */
    requireIntegrationWrite?: (workspaceId: string) => Promise<void>
    oauth?: OAuthRuntimeConfig | undefined
  }

const exchangeFailed = () =>
  new HttpError(502, 'OAUTH_EXCHANGE_FAILED', 'errors.oauthExchangeFailed')

function isProvider(value: string): value is OAuthProviderId {
  return (OAUTH_PROVIDER_IDS as readonly string[]).includes(value)
}

function bodyString(body: Record<string, unknown>, key: string, max = 2_048): string | undefined {
  const value = body[key]
  if (value === undefined || value === null) return undefined
  // eslint-disable-next-line no-control-regex
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
  return value
}

function sourceError(error: unknown): never {
  if (isConnectorError(error))
    throw new HttpError(502, `SOURCE_${error.code}`, `errors.source.${error.code}`)
  if (error instanceof PresetError || error instanceof DraftError)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', error.errors)
  throw error
}

export function registerOAuthRoutes(app: Hono<Env>, deps: OAuthRouteDeps) {
  const limiter = new RateLimiter(deps.now, 30, 60_000)
  const used = new UsedNonces()
  const clientFor = (provider: OAuthProviderId) =>
    deps.oauth?.stateSecret ? deps.oauth.clients[provider] : undefined

  app.get('/oauth/providers', async (c) => {
    await deps.requireUser(c)
    return c.json<OAuthProvidersDto>({
      providers: OAUTH_PROVIDER_IDS.map((id) => ({
        id,
        configured: clientFor(id) !== undefined,
        needsPortal: oauthProviderSpec(id).needsPortal,
        fields: oauthFields(id),
      })),
    })
  })

  app.post('/workspaces/:workspaceId/sources/oauth/:provider/start', async (c) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const provider = c.req.param('provider')
    if (!isProvider(provider))
      throw new HttpError(404, 'OAUTH_PROVIDER_NOT_FOUND', 'errors.notFound')
    const client = clientFor(provider)
    if (!client || !deps.oauth)
      throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    const body = await jsonObject(c)
    const spec = oauthProviderSpec(provider)
    let portal: string | undefined
    if (spec.needsPortal) {
      portal = parseBitrixPortal(body['portal']) ?? undefined
      if (!portal)
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { portal: 'INVALID' })
    }
    let vals: Record<string, string> | undefined
    let business = true
    if (!SPECIAL.has(provider)) {
      const preset = oauthPreset(provider)
      if (!preset || !spec.authorizeUrl || !client.tokenUrl)
        throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
      vals = startValues(provider, body['values'])
      // Validates the values now (before consent) and tells whether a business slot is needed.
      const compiled = (() => {
        try {
          return compileOAuthPreset(preset, vals)
        } catch (error) {
          return sourceError(error)
        }
      })()
      business =
        connectionKindFor(restCapabilities(compiled.config, compiled.fieldMaps)) === 'business'
    }
    // Fail before the consent page when no business slot is free (ad platforms take none).
    try {
      if (business)
        assertCanAddBusinessConnection(await repo.getWorkspace(), await repo.listConnections())
    } catch (error) {
      if (error instanceof EntitlementError)
        throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
      throw error
    }
    const nonce = randomBytes(16).toString('base64url')
    const state = signOAuthState(
      {
        v: 1,
        p: provider,
        w: repo.workspaceId,
        u: c.get('userId'),
        ...(portal ? { portal } : {}),
        ...(vals && Object.keys(vals).length ? { vals } : {}),
        n: nonce,
        exp: deps.now().getTime() + OAUTH_STATE_TTL_MS,
      },
      deps.oauth.stateSecret,
    )
    const authorizeUrl =
      provider === 'amocrm'
        ? amoAuthorizeUrl(client.clientId, state)
        : provider === 'bitrix24'
          ? bitrixAuthorizeUrl(portal!, client.clientId, state)
          : genericAuthorizeUrl(provider, client, state)
    return c.json<OAuthStartDto>({ authorizeUrl, nonce })
  })

  app.post('/sources/oauth/:provider/complete', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const provider = c.req.param('provider')
    if (!isProvider(provider))
      throw new HttpError(404, 'OAUTH_PROVIDER_NOT_FOUND', 'errors.notFound')
    const client = clientFor(provider)
    if (!client || !deps.oauth)
      throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    const body = await jsonObject(c)
    const code = bodyString(body, 'code', 1_024)
    const stateToken = bodyString(body, 'state')
    const nonce = bodyString(body, 'nonce', 64)
    if (!code || !stateToken || !nonce) throw invalidState()
    const state = verifyOAuthState(stateToken, deps.oauth.stateSecret, deps.now())
    if (state.p !== provider || !safeEqual(state.u, userId) || !safeEqual(state.n, nonce))
      throw invalidState()
    // The callback is authorized again: state possession never substitutes for live tenant access.
    const membership = (await deps.runtime.store.listMemberships(userId)).find(
      (m) => m.workspaceId === state.w,
    )
    if (!membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'integrations.manage'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.runtime.store.forWorkspace(state.w)
    if ((await repo.getWorkspace()).status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!deps.requireIntegrationWrite)
      throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')
    await deps.requireIntegrationWrite(state.w)
    if (!used.consume(state.n, state.exp, deps.now())) throw invalidState()

    const activated =
      provider === 'amocrm'
        ? await completeAmo(repo, deps, client, code, bodyString(body, 'referer', 255), userId)
        : provider === 'bitrix24'
          ? await completeBitrix(
              repo,
              deps,
              client,
              code,
              state,
              bodyString(body, 'domain', 255),
              userId,
            )
          : await completeGeneric(repo, deps, provider, client, code, state, userId)
    return c.json<OAuthCompletedDto>(
      {
        workspaceId: state.w,
        source: { ...activated.connection, jobId: activated.jobId, jobState: activated.jobState },
      },
      201,
    )
  })
}

/** `values` of /start: plain strings of the preset's non-secret inputs, nothing else. */
function startValues(provider: OAuthProviderId, raw: unknown): Record<string, string> {
  if (raw === undefined || raw === null) return {}
  const allowed = new Set(oauthFields(provider))
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { values: 'INVALID' })
  const values: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (
      !allowed.has(key) ||
      typeof value !== 'string' ||
      value.length > 256 ||
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f]/.test(value)
    )
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
    values[key] = value
  }
  return values
}

function genericAuthorizeUrl(
  provider: OAuthProviderId,
  client: OAuthClientConfig,
  state: string,
): string {
  const spec = oauthProviderSpec(provider)
  const url = new URL(spec.authorizeUrl!)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', client.clientId)
  url.searchParams.set('redirect_uri', client.redirectUri)
  url.searchParams.set('state', state)
  if (spec.scope) url.searchParams.set('scope', spec.scope)
  for (const [k, v] of Object.entries(spec.authorizeParams ?? {})) url.searchParams.set(k, v)
  return url.toString()
}

/**
 * Generic authorization-code exchange at the provider's fixed token endpoint (form POST), then
 * the catalog preset on `oauth2`, probed and activated like any REST source. The source's kind
 * follows its capabilities, so a spend-only ad platform is auxiliary.
 */
async function completeGeneric(
  repo: Awaited<ReturnType<OAuthRouteDeps['runtime']['store']['forWorkspace']>>,
  deps: OAuthRouteDeps,
  provider: OAuthProviderId,
  client: OAuthClientConfig,
  code: string,
  state: OAuthState,
  actorId: string,
): Promise<ActivatedSourceDto> {
  const preset = oauthPreset(provider)
  if (!preset || !client.tokenUrl) throw exchangeFailed()
  let tokens: OAuthTokens
  try {
    const response = await (deps.restTransport ?? safeGetJson)({
      url: new URL(client.tokenUrl),
      method: 'POST',
      contentType: 'form',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.clientId,
        client_secret: client.clientSecret,
        redirect_uri: client.redirectUri,
      }).toString(),
      headers: { accept: 'application/json' },
      policy: deps.restEgress,
      timeoutMs: 15_000,
    })
    if (response.status !== 200) throw exchangeFailed()
    tokens = tokensFromResponse(response.body, deps.now())
  } catch (error) {
    if (error instanceof HttpError || error instanceof RestHttpError || isConnectorError(error))
      throw exchangeFailed()
    throw error
  }
  const credentials = oauthCredentials(tokens)
  const compiled = (() => {
    try {
      return compileOAuthPreset(preset, state.vals ?? {})
    } catch (error) {
      return sourceError(error)
    }
  })()
  const transport = deps.restTransport ? { transport: deps.restTransport } : {}
  const draft = await validateRestDraft(
    {
      connection: {
        baseUrl: compiled.config.baseUrl,
        auth: compiled.config.auth,
        staticHeaders: compiled.config.staticHeaders,
        ...(compiled.config.timezone ? { timezone: compiled.config.timezone } : {}),
        template: preset.id,
      },
      resources: compiled.config.resources,
      secrets: {},
      fieldMaps: compiled.fieldMaps,
      statusMaps: compiled.statusMaps,
    },
    {
      policy: deps.restEgress,
      credentials,
      now: deps.now,
      ...transport,
      ...(deps.oauthClients ? { oauthClients: deps.oauthClients } : {}),
    },
  ).catch(sourceError)
  assertDraftValid(draft)
  return activateRestSource(repo, deps, {
    draft,
    secrets: {},
    credentials,
    displayName: preset.name,
    links: [],
    actorId,
    category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,
  })
}

function bitrixAuthorizeUrl(portal: string, clientId: string, state: string): string {
  const url = new URL(`https://${portal}/oauth/authorize/`)
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('state', state)
  return url.toString()
}

async function completeAmo(
  repo: Awaited<ReturnType<OAuthRouteDeps['runtime']['store']['forWorkspace']>>,
  deps: OAuthRouteDeps,
  client: OAuthClientConfig,
  code: string,
  referer: string | undefined,
  actorId: string,
): Promise<ActivatedSourceDto> {
  // SSRF guard: the code is exchanged only at `{subdomain}.{fixed amoCRM zone}`.
  const account = parseAmoReferer(referer)
  if (!account.ok)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { referer: 'INVALID' })
  const transport = deps.amoTransport ?? fetchTransport
  let tokens: OAuthTokens
  try {
    tokens = await exchangeAmoCode({ config: account, client, code, transport, now: deps.now })
  } catch {
    throw exchangeFailed()
  }
  const credentials = oauthCredentials(tokens)
  const probe = amoClientFor({ credentials, now: deps.now }, account, transport)
  const [details, pipelines] = await Promise.all([
    fetchAmoAccount(probe),
    fetchAmoPipelines(probe),
  ]).catch(sourceError)
  return createAmoSource(
    repo,
    { ...deps, ...(deps.oauth?.clients.amocrm ? { amoOAuth: deps.oauth.clients.amocrm } : {}) },
    { account, details, pipelines, credentials, body: {}, actorId },
  )
}

async function completeBitrix(
  repo: Awaited<ReturnType<OAuthRouteDeps['runtime']['store']['forWorkspace']>>,
  deps: OAuthRouteDeps,
  client: OAuthClientConfig,
  code: string,
  state: OAuthState,
  domain: string | undefined,
  actorId: string,
): Promise<ActivatedSourceDto> {
  const portal = state.portal
  if (!portal || parseBitrixPortal(domain) !== portal) throw invalidState()
  const preset = presetById(BITRIX24_PRESET)
  if (!preset || !client.tokenUrl) throw exchangeFailed()
  // The token server comes from server configuration; `server_domain` from the callback is
  // never contacted.
  const url = new URL(client.tokenUrl)
  url.searchParams.set('grant_type', 'authorization_code')
  url.searchParams.set('client_id', client.clientId)
  url.searchParams.set('client_secret', client.clientSecret)
  url.searchParams.set('code', code)
  let tokens: OAuthTokens
  try {
    const response = await (deps.restTransport ?? safeGetJson)({
      url,
      headers: { accept: 'application/json' },
      policy: deps.restEgress,
      timeoutMs: 15_000,
    })
    const reported = (response.body as { domain?: unknown } | null)?.domain
    if (response.status !== 200 || (typeof reported === 'string' && reported !== portal))
      throw exchangeFailed()
    tokens = tokensFromResponse(response.body, deps.now())
  } catch (error) {
    if (error instanceof HttpError || error instanceof RestHttpError || isConnectorError(error))
      throw exchangeFailed()
    throw error
  }
  const credentials = oauthCredentials(tokens)
  const compiled = (() => {
    try {
      return compileOAuthPreset(preset, { portal })
    } catch (error) {
      return sourceError(error)
    }
  })()
  const transport = deps.restTransport ? { transport: deps.restTransport } : {}
  const draft = await validateRestDraft(
    {
      connection: {
        baseUrl: compiled.config.baseUrl,
        auth: compiled.config.auth,
        staticHeaders: compiled.config.staticHeaders,
        template: preset.id,
      },
      resources: compiled.config.resources,
      secrets: {},
      fieldMaps: compiled.fieldMaps,
      statusMaps: compiled.statusMaps,
    },
    { policy: deps.restEgress, credentials, now: deps.now, ...transport },
  ).catch(sourceError)
  assertDraftValid(draft)
  return activateRestSource(repo, deps, {
    draft,
    secrets: {},
    credentials,
    displayName: preset.name,
    links: [],
    actorId,
    category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,
  })
}
