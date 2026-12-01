import { randomBytes } from 'node:crypto'
import {
  compilePreset,
  CONNECTION_CATEGORY,
  PresetError,
  presetById,
} from '@aera/connector-presets'
import { DraftError, restCapabilities, validateRestDraft } from '@aera/connector-rest'
import { isConnectorError } from '@aera/connector-sdk'
import type { OAuthCompletedDto, OAuthStartDto } from '@aera/contracts'
import {
  assertCanAddBusinessConnection,
  connectionKindFor,
  EntitlementError,
  occupiesSourceSlot,
  type ConnectionCategory,
} from '@aera/domain'
import type { Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import {
  authorizedWorkspace,
  OAUTH_STATE_TTL_MS,
  signOAuthState,
  verifyOAuthState,
  WOOCOMMERCE_PROVIDER,
  type OAuthRouteDeps,
  type OAuthState,
} from './oauth'
import { RateLimiter } from './rate-limit'
import { activateRestSource, assertDraftValid } from './sources'

/**
 * WooCommerce one-click key (wc-auth, https://woocommerce.github.io/woocommerce-rest-api-docs/#rest-api-keys):
 * the customer approves "AERA, read" in their own store; the store posts a read-only REST key to
 * this API and sends the browser back to the website, which completes like any OAuth callback.
 * The key stays server-side: it is held in memory for minutes, then only in the credential vault.
 */

const MAX_PENDING_KEYS = 1_000
const KEY = /^ck_[0-9a-f]{40}$/
const SECRET = /^cs_[0-9a-f]{40}$/

type PendingKey = {
  workspaceId: string
  userId: string
  consumerKey: string
  consumerSecret: string
  expiresAt: number
}

/** Keys the store posted, by state nonce, until the browser comes back (bounded, expiring). */
class PendingWooCommerceKeys {
  private readonly keys = new Map<string, PendingKey>()

  private prune(now: Date) {
    const at = now.getTime()
    for (const [nonce, key] of this.keys) if (key.expiresAt <= at) this.keys.delete(nonce)
  }

  /** One key per round-trip: a second post for the same state is refused. */
  put(nonce: string, key: PendingKey, now: Date): boolean {
    this.prune(now)
    if (this.keys.has(nonce) || this.keys.size >= MAX_PENDING_KEYS) return false
    this.keys.set(nonce, key)
    return true
  }

  /** Once: the website forgets the round-trip after its callback, so there is no retry. */
  take(nonce: string, now: Date): PendingKey | undefined {
    this.prune(now)
    const key = this.keys.get(nonce)
    this.keys.delete(nonce)
    return key
  }
}

const invalid = (field: string) =>
  new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })
const invalidState = () => new HttpError(400, 'OAUTH_STATE_INVALID', 'errors.oauthStateInvalid')

/** A public HTTPS store address: no credentials, query or fragment; no trailing slash. */
export function parseStoreUrl(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 256) return null
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    return null
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

function sourceError(error: unknown): never {
  if (isConnectorError(error))
    throw new HttpError(502, `SOURCE_${error.code}`, `errors.source.${error.code}`)
  if (error instanceof PresetError || error instanceof DraftError)
    throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', error.errors)
  throw error
}

function compileWooCommerce(values: Record<string, string>) {
  const preset = presetById(WOOCOMMERCE_PROVIDER)
  if (!preset || preset.method !== 'api')
    throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
  try {
    return { preset, compiled: compilePreset(preset, values) }
  } catch (error) {
    return sourceError(error)
  }
}

function bodyText(body: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = body[key]
  return typeof value === 'string' && value.length <= max ? value : undefined
}

/** Registered before the generic OAuth routes, so `woocommerce` never reaches them. */
export function registerWooCommerceKeyRoutes(app: Hono<Env>, deps: OAuthRouteDeps) {
  const limiter = new RateLimiter(deps.now, 30, 60_000)
  const pending = new PendingWooCommerceKeys()
  const config = () =>
    deps.oauth?.stateSecret && deps.oauth.woocommerce
      ? { stateSecret: deps.oauth.stateSecret, ...deps.oauth.woocommerce }
      : undefined

  app.post(`/workspaces/:workspaceId/sources/oauth/${WOOCOMMERCE_PROVIDER}/start`, async (c) => {
    const { repo } = await deps.access(c, 'integrations.manage')
    if (!limiter.allow(c.get('userId')))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const settings = config()
    if (!settings) throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    const body = await jsonObject(c)
    const values = body['values']
    const siteUrl = parseStoreUrl(
      values && typeof values === 'object' ? (values as Record<string, unknown>)['siteUrl'] : null,
    )
    if (!siteUrl) throw invalid('siteUrl')
    // Placeholder keys validate the address and keep the business-slot check before consent.
    const { compiled } = compileWooCommerce({
      siteUrl,
      consumerKey: `ck_${'0'.repeat(40)}`,
      consumerSecret: `cs_${'0'.repeat(40)}`,
    })
    try {
      const capabilities = restCapabilities(compiled.config, compiled.fieldMaps)
      if (occupiesSourceSlot({ kind: connectionKindFor(capabilities), capabilities }))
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
        p: WOOCOMMERCE_PROVIDER,
        w: repo.workspaceId,
        u: c.get('userId'),
        vals: { siteUrl },
        n: nonce,
        exp: deps.now().getTime() + OAUTH_STATE_TTL_MS,
      },
      settings.stateSecret,
    )
    const returnUrl = new URL(settings.returnUrl)
    // The website callback expects `code` and `state`; the key itself never passes the browser.
    returnUrl.searchParams.set('code', WOOCOMMERCE_PROVIDER)
    returnUrl.searchParams.set('state', state)
    const authorizeUrl = new URL(`${siteUrl}/wc-auth/v1/authorize`)
    authorizeUrl.searchParams.set('app_name', 'AERA')
    authorizeUrl.searchParams.set('scope', 'read')
    authorizeUrl.searchParams.set('user_id', state)
    authorizeUrl.searchParams.set('return_url', returnUrl.toString())
    authorizeUrl.searchParams.set('callback_url', settings.callbackUrl)
    return c.json<OAuthStartDto>({ authorizeUrl: authorizeUrl.toString(), nonce })
  })

  // The store posts the key here before redirecting the browser (server to server, no session).
  // No shared rate limit: anyone could exhaust it. The signed state (a cheap HMAC check) gates
  // everything, and each state carries at most one key into the bounded pending map.
  app.post(`/sources/oauth/${WOOCOMMERCE_PROVIDER}/keys`, async (c) => {
    const settings = config()
    if (!settings) throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    const body = await jsonObject(c)
    const stateToken = bodyText(body, 'user_id', 2_048)
    if (!stateToken) throw invalidState()
    const state = verifyOAuthState(stateToken, settings.stateSecret, deps.now())
    if (state.p !== WOOCOMMERCE_PROVIDER) throw invalidState()
    const consumerKey = bodyText(body, 'consumer_key', 64)
    const consumerSecret = bodyText(body, 'consumer_secret', 64)
    if (body['key_permissions'] !== 'read' || !consumerKey || !KEY.test(consumerKey))
      throw invalid('consumer_key')
    if (!consumerSecret || !SECRET.test(consumerSecret)) throw invalid('consumer_secret')
    if (
      !pending.put(
        state.n,
        {
          workspaceId: state.w,
          userId: state.u,
          consumerKey,
          consumerSecret,
          expiresAt: state.exp,
        },
        deps.now(),
      )
    )
      throw invalidState()
    return c.json({ ok: true })
  })

  app.post(`/sources/oauth/${WOOCOMMERCE_PROVIDER}/complete`, async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const settings = config()
    if (!settings) throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    const body = await jsonObject(c)
    const stateToken = bodyText(body, 'state', 2_048)
    const nonce = bodyText(body, 'nonce', 64)
    if (body['code'] !== WOOCOMMERCE_PROVIDER || !stateToken || !nonce) throw invalidState()
    const state: OAuthState = verifyOAuthState(stateToken, settings.stateSecret, deps.now())
    if (state.p !== WOOCOMMERCE_PROVIDER || state.u !== userId || state.n !== nonce)
      throw invalidState()
    const repo = await authorizedWorkspace(deps, userId, state.w)
    const params = body['params']
    const denied =
      params && typeof params === 'object' && (params as Record<string, unknown>)['success'] === '0'
    const key = pending.take(state.n, deps.now())
    if (!key) {
      if (denied) throw new HttpError(400, 'OAUTH_DENIED', 'errors.oauthStateInvalid')
      throw new HttpError(502, 'OAUTH_EXCHANGE_FAILED', 'errors.oauthExchangeFailed')
    }
    if (key.workspaceId !== state.w || key.userId !== userId) throw invalidState()
    const { preset, compiled } = compileWooCommerce({
      siteUrl: state.vals?.['siteUrl'] ?? '',
      consumerKey: key.consumerKey,
      consumerSecret: key.consumerSecret,
    })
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
        secrets: compiled.secrets,
        fieldMaps: compiled.fieldMaps,
        statusMaps: compiled.statusMaps,
      },
      { policy: deps.restEgress, ...transport },
    ).catch(sourceError)
    assertDraftValid(draft)
    const activated = await activateRestSource(repo, deps, {
      draft,
      secrets: compiled.secrets,
      displayName: preset.name,
      links: [],
      actorId: userId,
      category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,
    })
    return c.json<OAuthCompletedDto>(
      {
        workspaceId: state.w,
        source: { ...activated.connection, jobId: activated.jobId, jobState: activated.jobState },
      },
      201,
    )
  })
}
