import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  amoAuthorizeUrl,
  amoClientFor,
  exchangeAmoCode,
  fetchAmoAccount,
  fetchAmoPipelines,
  fetchTransport,
  isKommoZone,
  parseAmoReferer,
} from '@aera/connector-amocrm'
import {
  compileOAuthPreset,
  compileOAuthPresetWithContext,
  CONNECTION_CATEGORY,
  planConnection,
  PresetError,
  PRESETS,
  presetById,
  providerManifest,
  type ApiPreset,
  type OAuthPresetConfig,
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
  OAUTH_FIELDS,
  oauthCredentials,
  tokensFromResponse,
  type OAuthClientConfig,
  type OAuthTokens,
} from '@aera/connector-sdk'
import type {
  ActivatedSourceDto,
  IntegrationProvidersDto,
  OAuthCompletedDto,
  OAuthProvidersDto,
  OAuthStartDto,
} from '@aera/contracts'
import type {
  GoogleAnalyticsDiscoveryDto,
  GoogleAnalyticsPropertyDto,
  GoogleAnalyticsSelectedDto,
} from '@aera/contracts/google-analytics'
import {
  assertCanAddBusinessConnection,
  connectionKindFor,
  effectiveAttemptState,
  EntitlementError,
  occupiesSourceSlot,
  workspaceRoleHasPermission,
  type ConnectionCategory,
} from '@aera/domain'
import {
  OAUTH_PROVIDER_IDS,
  oauthProviderSpec,
  type OAuthProviderId,
} from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import type { WorkspaceRepository } from '@aera/ingestion'
import { createAmoSource, type AmoRouteDeps } from './amocrm'
import {
  AIRTABLE_BASE_ID,
  AIRTABLE_TABLE_ID,
  AIRTABLE_FIELD_ID,
  AirtableMetadataHttpError,
  createAirtableBatchPacer,
  airtableFieldMappingAuthorized,
  airtablePrimaryLabelField,
  listAirtableBases,
  listAirtableTables,
} from './airtable-discovery'
import { DurableAirtableSelections } from './airtable-durable-selections'
import { listGoogleAnalyticsProperties } from './google-analytics'
import {
  listYandexMetricaCounters,
  PendingYandexMetricaSelections,
} from './yandex-metrica-discovery'
import { HttpError, jsonObject, type Env } from './http'
import {
  buildAuthorizationCodeRequest,
  oauthAuthorizeScope,
  oauthGrantedScopes,
  oauthCallbackCodeParam,
  oauthCallbackValues,
  oauthTokenEndpoint,
  oauthTokenResponseValues,
  oauthTokensFromPresetResponse,
  oauthPkceChallenge,
  oauthPkceVerifier,
} from './oauth-generic'
import { RateLimiter } from './rate-limit'
import { airtableProbeTransport } from './airtable-probe-gate'
import { registerSmartConnectRoutes } from './smart-connect'
import type { WazzupLabelConfig } from './wazzup-label-oauth'
import { verifyBitrixOAuthTenant } from './bitrix24-oauth-tenant'
import {
  activateRestSource,
  assertDraftValid,
  assertSameSource,
  isSameSource,
  reconnectTarget,
  replaceSourceCredentials,
  replaceAirtableGrantCredentials,
  airtableGroupRequiresBatchReconnect,
  type SourceRouteDeps,
} from './sources'

/**
 * OAuth consent connect (ADR-017): start → provider consent page → the website's callback →
 * complete. Tokens are exchanged and stored here, server-side, in the credential vault only;
 * they are never logged or returned.
 */

export type OAuthRuntimeConfig = {
  /** Wazzup Label partner credentials: API only. Customer grant verified separately. */
  wazzupLabel?: WazzupLabelConfig
  /** HMAC key of `state`; at least 32 characters. */
  stateSecret: string
  clients: Partial<Record<OAuthProviderId, OAuthClientConfig>>
  /** An unpublished Bitrix24 app may only be tested by the owner of one explicit workspace. */
  bitrix24Sandbox?: { portal: string; workspaceId: string }
  /**
   * WooCommerce one-click key: the store posts a read-only key to `callbackUrl` (this API), then
   * sends the browser to `returnUrl` (the website's connect callback). No application to register.
   */
  woocommerce?: { callbackUrl: string; returnUrl: string }
}

/** Not an OAuth client: the store itself issues a read-only REST key (WooCommerce wc-auth). */
export const WOOCOMMERCE_PROVIDER = 'woocommerce' as const
type StateProvider = OAuthProviderId | typeof WOOCOMMERCE_PROVIDER

export const OAUTH_STATE_TTL_MS = 10 * 60_000
export const GOOGLE_ANALYTICS_SELECTION_TTL_MS = 10 * 60_000
const GOOGLE_ANALYTICS_PROVIDER = 'google-analytics' as const
const AIRTABLE_PROVIDER = 'airtable' as const
const METRICA_PROVIDER = 'yandex_metrica' as const
const MAX_PENDING_GOOGLE_ANALYTICS_SELECTIONS = 1_000
const MAX_PENDING_GOOGLE_ANALYTICS_DISCOVERIES = 1_000
/** The catalog preset whose template an OAuth-connected Bitrix24 portal runs on. */
const BITRIX24_PRESET = 'bitrix24'
/** Providers with their own consent and exchange; every other one uses the generic flow. */
const SPECIAL: ReadonlySet<OAuthProviderId> = new Set(['amocrm', 'kommo', 'bitrix24'])

/** The catalog preset an OAuth provider connects (ids are equal by contract), on `oauth2`. */
function oauthPreset(provider: OAuthProviderId): ApiPreset | undefined {
  const preset = presetById(provider)
  return preset?.method === 'api' && preset.oauth ? preset : undefined
}

/**
 * Preset inputs the provider itself returns with consent (token response or callback, e.g. the
 * Ecwid store id). They are never asked before consent; the returned value is used instead.
 */
function oauthContextKeys(preset: ApiPreset | undefined): Set<string> {
  return new Set([
    ...Object.keys(preset?.oauth?.tokenResponse?.values ?? {}),
    ...Object.keys(preset?.oauth?.tokenResponse?.originSubdomains ?? {}),
    ...Object.keys(preset?.oauth?.callback?.values ?? {}),
  ])
}

/** Non-secret preset inputs the site sends as `values` to /start (generic providers only). */
function oauthFields(provider: OAuthProviderId): string[] {
  if (SPECIAL.has(provider) || provider === AIRTABLE_PROVIDER || provider === METRICA_PROVIDER)
    return []
  const preset = oauthPreset(provider)
  const fromProvider = oauthContextKeys(preset)
  return (preset?.fields ?? [])
    .filter((field) => !field.secret && !fromProvider.has(field.key))
    .filter((field) => provider !== GOOGLE_ANALYTICS_PROVIDER || field.key !== 'propertyId')
    .map((field) => field.key)
}

export type OAuthState = {
  v: 1
  p: StateProvider
  w: string
  u: string
  portal?: string
  /** Non-secret preset values given at start (generic providers). */
  vals?: Record<string, string>
  /** Existing connection this consent reconnects instead of creating a source. */
  c?: string
  /** Exact non-secret consent scope requested on the provider authorization page. */
  scope?: string
  n: string
  /** Expiry, unix milliseconds. */
  exp: number
  /** Signed negotiation flag preserves in-flight non-PKCE consents during rollout. */
  pkce?: true
  /** Smart Connect attempt this consent completes (ТЗ §10.1); server id, not customer input. */
  a?: string
}

const mac = (payload: string, secret: string) =>
  createHmac('sha256', secret).update(payload).digest('base64url')

export function signOAuthState(state: OAuthState, secret: string): string {
  const payload = Buffer.from(JSON.stringify(state)).toString('base64url')
  return `${payload}.${mac(payload, secret)}`
}

const invalidState = () => new HttpError(400, 'OAUTH_STATE_INVALID', 'errors.oauthStateInvalid')
const invalidSelection = () =>
  new HttpError(400, 'OAUTH_SELECTION_INVALID', 'errors.oauthStateInvalid')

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
    !(state.p === WOOCOMMERCE_PROVIDER || OAUTH_PROVIDER_IDS.includes(state.p)) ||
    typeof state.w !== 'string' ||
    typeof state.u !== 'string' ||
    typeof state.n !== 'string' ||
    typeof state.exp !== 'number' ||
    !Number.isSafeInteger(state.exp) ||
    (state.pkce !== undefined && state.pkce !== true) ||
    (state.c !== undefined && typeof state.c !== 'string') ||
    (state.a !== undefined && (typeof state.a !== 'string' || state.a.length > 100)) ||
    (state.scope !== undefined &&
      (typeof state.scope !== 'string' ||
        !state.scope.trim() ||
        state.scope.length > 2_048 ||
        Array.from(state.scope).some((character) => {
          const code = character.charCodeAt(0)
          return code < 32 || code === 127
        }))) ||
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
 * Acceptance is atomic in the workspace repository and survives API restarts/replicas.
 * Only a nonce hash and binding metadata are persisted, never the provider code or tokens.
 */
async function consumeState(
  repo: WorkspaceRepository,
  state: OAuthState,
  now: Date,
): Promise<void> {
  const accepted = await repo.consumeOAuthState({
    nonceHash: createHash('sha256').update(state.n).digest('hex'),
    userId: state.u,
    provider: state.p,
    expiresAt: new Date(state.exp).toISOString(),
    consumedAt: now.toISOString(),
  })
  if (!accepted) throw invalidState()
}

type PendingGoogleAnalyticsSelection = {
  workspaceId: string
  userId: string
  /** Set when the consent reconnects an existing GA4 source. */
  reconnectId?: string
  values: Record<string, string>
  credentials: Record<string, string>
  grantedScopes: string[]
  properties: GoogleAnalyticsPropertyDto[]
  expiresAt: number
  reservedBy?: string
}

/**
 * Short-lived server-only bridge between Google OAuth and property selection. The browser gets
 * only the opaque random id and safe property descriptors, never OAuth credentials.
 */
export class PendingGoogleAnalyticsSelections {
  private readonly grants = new Map<string, PendingGoogleAnalyticsSelection>()

  private prune(now: Date) {
    const at = now.getTime()
    for (const [id, grant] of this.grants) if (grant.expiresAt <= at) this.grants.delete(id)
  }

  create(
    grant: Omit<PendingGoogleAnalyticsSelection, 'expiresAt' | 'reservedBy'>,
    now: Date,
  ): { selectionId: string; expiresAt: string } {
    this.prune(now)
    if (this.grants.size >= MAX_PENDING_GOOGLE_ANALYTICS_SELECTIONS)
      throw new HttpError(503, 'OAUTH_SELECTION_CAPACITY', 'errors.generic')
    const selectionId = randomBytes(24).toString('base64url')
    const expiresAt = now.getTime() + GOOGLE_ANALYTICS_SELECTION_TTL_MS
    this.grants.set(selectionId, { ...grant, expiresAt })
    return { selectionId, expiresAt: new Date(expiresAt).toISOString() }
  }

  peek(selectionId: string, userId: string, now: Date): PendingGoogleAnalyticsSelection | null {
    this.prune(now)
    const grant = this.grants.get(selectionId)
    return grant && safeEqual(grant.userId, userId) ? grant : null
  }

  reserve(
    selectionId: string,
    userId: string,
    propertyId: string,
    now: Date,
  ): PendingGoogleAnalyticsSelection | null {
    const grant = this.peek(selectionId, userId, now)
    if (
      !grant ||
      grant.reservedBy !== undefined ||
      !grant.properties.some((property) => property.propertyId === propertyId)
    )
      return null
    grant.reservedBy = userId
    return grant
  }

  commit(selectionId: string, userId: string): boolean {
    const grant = this.grants.get(selectionId)
    if (!grant?.reservedBy || !safeEqual(grant.reservedBy, userId)) return false
    this.grants.delete(selectionId)
    return true
  }

  release(selectionId: string, userId: string): boolean {
    const grant = this.grants.get(selectionId)
    if (!grant?.reservedBy || !safeEqual(grant.reservedBy, userId)) return false
    delete grant.reservedBy
    return true
  }

  consume(
    selectionId: string,
    userId: string,
    propertyId: string,
    now: Date,
  ): PendingGoogleAnalyticsSelection | null {
    const grant = this.reserve(selectionId, userId, propertyId, now)
    if (!grant) return null
    this.commit(selectionId, userId)
    return grant
  }
}

type GoogleAnalyticsExchange = {
  grantedScopes: string[]
  tokens: OAuthTokens
  values: Record<string, string>
  tokenUrl: string
}

type PendingGoogleAnalyticsDiscovery = {
  workspaceId: string
  userId: string
  expiresAt: number
  stateExpiresAt: number
  exchange?: GoogleAnalyticsExchange
  ready?: GoogleAnalyticsDiscoveryDto
  flight?: Promise<GoogleAnalyticsDiscoveryDto>
}

/**
 * Retry-safe server-only staging for the one-time authorization-code exchange. Once exchange
 * succeeds, tokens and provider-returned values are retained until property discovery succeeds,
 * so a transient Admin API failure never requires the authorization code to be exchanged again.
 */
class PendingGoogleAnalyticsDiscoveries {
  private readonly stages = new Map<string, PendingGoogleAnalyticsDiscovery>()

  private prune(now: Date) {
    const at = now.getTime()
    for (const [nonce, stage] of this.stages) if (stage.expiresAt <= at) this.stages.delete(nonce)
  }

  async run(
    nonce: string,
    binding: { workspaceId: string; userId: string; expiresAt: number },
    now: Date,
    worker: (
      exchange: GoogleAnalyticsExchange | undefined,
      stageExchange: (exchange: GoogleAnalyticsExchange) => void,
    ) => Promise<GoogleAnalyticsDiscoveryDto>,
  ): Promise<GoogleAnalyticsDiscoveryDto> {
    this.prune(now)
    let stage = this.stages.get(nonce)
    if (!stage) {
      if (this.stages.size >= MAX_PENDING_GOOGLE_ANALYTICS_DISCOVERIES)
        throw new HttpError(503, 'OAUTH_DISCOVERY_CAPACITY', 'errors.generic')
      stage = { ...binding, stateExpiresAt: binding.expiresAt }
      this.stages.set(nonce, stage)
    } else if (
      !safeEqual(stage.workspaceId, binding.workspaceId) ||
      !safeEqual(stage.userId, binding.userId) ||
      stage.stateExpiresAt !== binding.expiresAt
    ) {
      throw invalidState()
    }

    if (stage.ready) return stage.ready
    if (stage.flight) return stage.flight

    const current = stage
    const flight = worker(current.exchange, (exchange) => {
      current.exchange = exchange
    })
      .then((discovery) => {
        current.ready = discovery
        current.expiresAt = Math.max(current.expiresAt, Date.parse(discovery.expiresAt))
        return discovery
      })
      .finally(() => {
        delete current.flight
      })
    current.flight = flight
    return flight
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

/** Only published, normalized Core error IDs can leave the Airtable batch boundary.
 * Unknown HttpError codes, exception text and all provider responses are fail-closed. */
const AIRTABLE_PUBLIC_BATCH_ERRORS = new Set([
  'SOURCE_ALREADY_CONNECTED',
  'ENTITLEMENT_EXCEEDED',
  'MAPPING_INVALID',
  'VALIDATION_FAILED',
  'SOURCE_IDENTITY_UNVERIFIED',
  'RATE_LIMITED',
  'PERMISSION_DENIED',
  'SOURCE_AUTH_INVALID',
  'SOURCE_AUTH_EXPIRED',
  'SOURCE_AUTH_REVOKED',
  'SOURCE_AUTH_FAILED',
  'SOURCE_AUTH_SCOPE_MISSING',
  'SOURCE_RATE_LIMITED',
  'SOURCE_PROVIDER_UNAVAILABLE',
  'SOURCE_PROVIDER_SCHEMA_CHANGED',
  'SOURCE_PROVIDER_APP_APPROVAL_REQUIRED',
  'SOURCE_TIMEOUT',
  'SOURCE_NETWORK',
  'SOURCE_INVALID_JSON',
  'SOURCE_RESOURCE_ACCESS_DENIED',
  'SOURCE_RESOURCE_UNAVAILABLE',
])

export function airtableBatchPublicErrorCode(error: unknown): string {
  if (!(error instanceof HttpError)) return 'SOURCE_CONNECT_FAILED'
  return AIRTABLE_PUBLIC_BATCH_ERRORS.has(error.code) ? error.code : 'SOURCE_CONNECT_FAILED'
}

/** Per-row batch failures bypass the API onError handler.
 * Retain a bounded, secret-free TypeError phase and source location, never its message or stack. */
export type AirtableBatchActivationPhase = 'duplicate' | 'credentials' | 'probe' | 'persistence'

/** No untrusted Error.name/message or provider response is included in logs. */
export function airtableBatchFailureClass(error: unknown): {
  kind: 'type_error' | 'draft_error' | 'http_error' | 'connector_error' | 'other'
  probeCode: string | null
} {
  const kind =
    error instanceof TypeError
      ? 'type_error'
      : error instanceof DraftError
        ? 'draft_error'
        : error instanceof HttpError
          ? 'http_error'
          : isConnectorError(error)
            ? 'connector_error'
            : 'other'
  const code = error instanceof DraftError ? error.errors['resources.records'] : undefined
  const allowed = new Set([
    'SYNC_FAILED',
    'AUTH_INVALID',
    'AUTH_EXPIRED',
    'AUTH_REVOKED',
    'AUTH_SCOPE_MISSING',
    'PROVIDER_UNAVAILABLE',
    'PROVIDER_SCHEMA_CHANGED',
    'RATE_LIMITED',
    'NETWORK',
    'TIMEOUT',
    'INVALID_JSON',
  ])
  return { kind, probeCode: typeof code === 'string' && allowed.has(code) ? code : null }
}
export function airtableBatchTypeErrorDiagnostic(
  error: unknown,
  phase: AirtableBatchActivationPhase,
): { kind: 'TypeError'; phase: AirtableBatchActivationPhase; frames: string[] } | null {
  if (!(error instanceof TypeError)) return null
  const frames = (error.stack ?? '')
    .split('\n')
    .slice(1, 6)
    .flatMap((line) => {
      const location = line.match(/([A-Za-z0-9_.-]+\.(?:[cm]?js|ts)):(\d{1,7}):(\d{1,7})\)?\s*$/)
      return location ? [location.slice(1).join(':')] : []
    })
  return { kind: 'TypeError', phase, frames }
}

/** The REST probe wraps read errors inside DraftError field codes before activation.
 * Unwrap only known Airtable resource-read failures; never return arbitrary probe details. */
export function airtableProbePublicErrorCode(
  errors: Readonly<Record<string, string>>,
): string | null {
  const entries = Object.entries(errors)
  const only = entries[0]
  if (entries.length !== 1 || !only || only[0] !== 'resources.records') return null
  const code = only[1]
  const safe: Record<string, string> = {
    AUTH_INVALID: 'SOURCE_AUTH_INVALID',
    AUTH_EXPIRED: 'SOURCE_AUTH_EXPIRED',
    AUTH_REVOKED: 'SOURCE_AUTH_REVOKED',
    AUTH_SCOPE_MISSING: 'SOURCE_AUTH_SCOPE_MISSING',
    RATE_LIMITED: 'SOURCE_RATE_LIMITED',
    PROVIDER_UNAVAILABLE: 'SOURCE_PROVIDER_UNAVAILABLE',
    PROVIDER_SCHEMA_CHANGED: 'SOURCE_PROVIDER_SCHEMA_CHANGED',
  }
  return Object.prototype.hasOwnProperty.call(safe, code) ? (safe[code] ?? null) : null
}

/** A Direct Reports response is provider evidence, not a malformed customer form.
 * The REST probe wraps its normalized provider failure in a field-keyed DraftError.
 * Expose only allowlisted public codes, never the raw report response or token. */
export function yandexDirectProbePublicErrorCode(
  errors: Readonly<Record<string, string>>,
): string | null {
  const entries = Object.entries(errors)
  const only = entries[0]
  if (entries.length !== 1 || only?.[0] !== 'resources.campaign_days') return null
  const codes: Record<string, string> = {
    PROVIDER_APP_APPROVAL_REQUIRED: 'SOURCE_PROVIDER_APP_APPROVAL_REQUIRED',
    AUTH_INVALID: 'SOURCE_AUTH_INVALID',
    AUTH_EXPIRED: 'SOURCE_AUTH_EXPIRED',
    AUTH_REVOKED: 'SOURCE_AUTH_REVOKED',
    AUTH_SCOPE_MISSING: 'SOURCE_AUTH_SCOPE_MISSING',
    RATE_LIMITED: 'SOURCE_RATE_LIMITED',
    PROVIDER_UNAVAILABLE: 'SOURCE_PROVIDER_UNAVAILABLE',
    PROVIDER_SCHEMA_CHANGED: 'SOURCE_PROVIDER_SCHEMA_CHANGED',
    // An unrecognized 400 from Direct Reports is a provider/probe rejection,
    // never an invalid field in the customer's OAuth setup form.
    VALIDATION_FAILED: 'SOURCE_VALIDATION_FAILED',
  }
  return Object.prototype.hasOwnProperty.call(codes, only[1]) ? (codes[only[1]] ?? null) : null
}

export async function authorizedWorkspace(
  deps: OAuthRouteDeps,
  userId: string,
  workspaceId: string,
) {
  const membership = (await deps.runtime.store.listMemberships(userId)).find(
    (candidate) => candidate.workspaceId === workspaceId,
  )
  if (!membership || membership.status !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  if (!workspaceRoleHasPermission(membership.role, 'integrations.manage'))
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  const repo = await deps.runtime.store.forWorkspace(workspaceId)
  if ((await repo.getWorkspace()).status !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  return repo
}

function googleAnalyticsDisplayName(property: GoogleAnalyticsPropertyDto): string {
  const suffix = ` · ${property.propertyId}`
  const prefix = `GA4 · ${property.propertyName}`
  return `${prefix.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`
}

export function registerOAuthRoutes(app: Hono<Env>, deps: OAuthRouteDeps) {
  const limiter = new RateLimiter(deps.now, 30, 60_000)
  const googleSelections = new PendingGoogleAnalyticsSelections()
  const googleDiscoveries = new PendingGoogleAnalyticsDiscoveries()
  const airtableSelections = new DurableAirtableSelections(deps.runtime.store, deps.runtime.vault)
  const metricaSelections = new PendingYandexMetricaSelections()
  const clientFor = (provider: OAuthProviderId) =>
    deps.oauth?.stateSecret ? deps.oauth.clients[provider] : undefined
  const isBitrixSandboxOwner = async (userId: string, workspaceId: string) => {
    const sandbox = deps.oauth?.bitrix24Sandbox
    if (!sandbox || !clientFor('bitrix24') || sandbox.workspaceId !== workspaceId) return false
    const memberships = await deps.runtime.store.listMemberships(userId)
    return memberships.some((m) =>
      m.workspaceId === workspaceId && m.status === 'active' && m.role === 'owner')
  }

  app.get('/oauth/providers', async (c) => {
    await deps.requireUser(c)
    return c.json<OAuthProvidersDto>({
      providers: [
        ...OAUTH_PROVIDER_IDS.map((id) => ({
          id,
          configured: clientFor(id) !== undefined,
          needsPortal: oauthProviderSpec(id).needsPortal,
          fields: oauthFields(id),
        })),
        // WooCommerce needs only the store address; the store's own approval screen issues the key.
        {
          id: WOOCOMMERCE_PROVIDER,
          configured: Boolean(deps.oauth?.stateSecret && deps.oauth.woocommerce),
          needsPortal: false,
          fields: ['siteUrl'],
        },
      ],
    })
  })

  const delegatedConfigured = (preset: (typeof PRESETS)[number]): boolean => {
    if (preset.id === WOOCOMMERCE_PROVIDER)
      return Boolean(deps.oauth?.stateSecret && deps.oauth.woocommerce)
    const client = preset.method === 'api' && preset.oauth ? preset.oauth.client : preset.id
    return isProvider(client) && clientFor(client) !== undefined
  }
  registerSmartConnectRoutes(app, { access: deps.access, now: deps.now, delegatedConfigured })

  // Smart Connect catalog: every system with the simplest official way to connect it today.
  // Readiness comes from the reviewed manifest; a configured client alone is not enough.
  app.get('/integration-providers', async (c) => {
    const userId = await deps.requireUser(c)
    // Query is untrusted: only exact equality against the protected workspace enables testing.
    const testWorkspaceId = c.req.query('workspaceId') ?? ''
    const sandboxAllowed = await isBitrixSandboxOwner(userId, testWorkspaceId)
    return c.json<IntegrationProvidersDto>({
      providers: PRESETS.map((preset) => {
        const manifest = providerManifest(preset)
        const plan = planConnection(manifest, { delegatedConfigured: delegatedConfigured(preset) })
        // Do not mark an unpublished app as LIVE. This is a scoped test-only CTA.
        const testOnly = preset.id === 'bitrix24' && sandboxAllowed
        const selected = testOnly ? {
          ...plan,
          action: 'connect' as const,
          method: 'oauth' as const,
          alternatives: [{ action: plan.action, method: plan.method }, ...plan.alternatives],
          delegatedUnavailable: undefined,
        } : plan
        return {
          id: manifest.providerId,
          name: manifest.displayName,
          category: manifest.category,
          region: manifest.region,
          manifestVersion: manifest.manifestVersion,
          supportedAuth: [...manifest.supportedAuth],
          registration: manifest.registration,
          action: selected.action,
          method: selected.method,
          alternatives: selected.alternatives,
          ...(selected.delegatedUnavailable ? { delegatedUnavailable: selected.delegatedUnavailable } : {}),
          ...(testOnly ? { testOnly: true, testPortal: deps.oauth!.bitrix24Sandbox!.portal } : {}),
          writeAccess: selected.writeAccess,
          dataClass: manifest.dataClass,
          docsUrl: manifest.docsUrl,
          // Templated key pages need the customer's own account address; the site renders those.
          ...(manifest.keyUrl && !manifest.keyUrl.includes('{{')
            ? { keyUrl: manifest.keyUrl }
            : {}),
        }
      }),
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
    const reconnectId =
      typeof body['connectionId'] === 'string' ? body['connectionId'].slice(0, 100) : undefined
    const attemptId = await waitingAttemptFor(repo, body['attemptId'], {
      provider,
      userId: c.get('userId'),
      reconnectId,
      now: deps.now(),
    })
    if (reconnectId !== undefined) {
      // Re-consent writes new tokens onto the same source; amoCRM, Kommo and Bitrix24 are not yet.
      const { config } = await reconnectTarget(repo, reconnectId)
      // Only systems whose request names the account can prove the consent is for the same one.
      if (!oauthPreset(provider)?.account?.length)
        throw new HttpError(
          409,
          'PRESET_RECONNECT_UNSUPPORTED',
          'errors.sourceReconnectUnsupported',
        )
      if (
        SPECIAL.has(provider) ||
        config.auth.kind !== 'oauth2' ||
        config.template !== oauthPreset(provider)?.id
      )
        throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
    }
    const spec = oauthProviderSpec(provider)
    let portal: string | undefined
    if (spec.needsPortal) {
      portal = parseBitrixPortal(body['portal']) ?? undefined
      if (!portal)
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { portal: 'INVALID' })
    }
    if (provider === 'bitrix24' && (
      !deps.oauth.bitrix24Sandbox || portal !== deps.oauth.bitrix24Sandbox.portal ||
      !await isBitrixSandboxOwner(c.get('userId'), repo.workspaceId)
    ))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    let vals: Record<string, string> | undefined
    let authorizeScope: string | undefined
    let occupiesSlot = true
    if (!SPECIAL.has(provider)) {
      const preset = oauthPreset(provider)
      const hasTokenEndpoint = preset?.oauth?.tokenEndpoint
        ? Boolean(client.tokenUrl || client.tokenUrls?.length)
        : Boolean(client.tokenUrl)
      if (
        !preset ||
        !(spec.authorizeUrl || spec.resolveAccount) ||
        !(hasTokenEndpoint || spec.resolveAccount)
      )
        throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
      vals = startValues(provider, body['values'])
      if (spec.resolveAccount) {
        // The connector owns the exact account-host rule. Never build an OAuth destination
        // from an unverified user URL or permit an arbitrary token server.
        const account = spec.resolveAccount(vals)
        if (!account) throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
        vals = account.values
      }
      // GA4 property is discovered after Google consent, and values the provider returns with
      // consent are not known yet; placeholders validate the remaining preset values and keep
      // the business-slot calculation before consent.
      const placeholders = Object.fromEntries(
        [...oauthContextKeys(preset)].map((key) => [key, '1'] as const),
      )
      const compileValues =
        provider === GOOGLE_ANALYTICS_PROVIDER
          ? { ...vals, propertyId: '1' }
          : provider === AIRTABLE_PROVIDER
            ? {
                baseId: 'app00000000000000',
                tableId: 'tbl00000000000000',
                entity: 'opportunity',
                currency: 'USD',
              }
            : provider === METRICA_PROVIDER
              ? { counterId: '1', currency: 'RUB' }
              : { ...placeholders, ...vals }
      const compiled = (() => {
        try {
          return compileOAuthPreset(preset, compileValues)
        } catch (error) {
          return sourceError(error)
        }
      })()
      authorizeScope = (() => {
        try {
          return oauthAuthorizeScope(spec.scope, preset.oauth, compileValues)
        } catch (error) {
          return sourceError(error)
        }
      })()
      const capabilities = restCapabilities(compiled.config, compiled.fieldMaps)
      occupiesSlot = occupiesSourceSlot({ kind: connectionKindFor(capabilities), capabilities })
    }
    // Fail before the consent page when no business slot is free (ad platforms and
    // payment-only sources take none).
    try {
      // A reconnect keeps the source's slot.
      if (occupiesSlot && reconnectId === undefined)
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
        ...(reconnectId !== undefined ? { c: reconnectId } : {}),
        ...(authorizeScope ? { scope: authorizeScope } : {}),
        n: nonce,
        exp: deps.now().getTime() + OAUTH_STATE_TTL_MS,
        ...(spec.pkce ? { pkce: true as const } : {}),
        ...(attemptId ? { a: attemptId } : {}),
      },
      deps.oauth.stateSecret,
    )
    const authorizeUrl =
      provider === 'amocrm' || provider === 'kommo'
        ? amoAuthorizeUrl(client.clientId, state, provider === 'kommo')
        : provider === 'bitrix24'
          ? bitrixAuthorizeUrl(portal!, client.clientId, state)
          : genericAuthorizeUrl(
              provider,
              client,
              state,
              authorizeScope,
              spec.pkce ? oauthPkceVerifier(state, deps.oauth.stateSecret) : undefined,
              vals,
            )
    return c.json<OAuthStartDto>({ authorizeUrl, nonce })
  })

  app.post('/sources/oauth/google-analytics/discover', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const client = clientFor(GOOGLE_ANALYTICS_PROVIDER)
    const preset = oauthPreset(GOOGLE_ANALYTICS_PROVIDER)
    if (!client || !deps.oauth || !preset)
      throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    const body = await jsonObject(c)
    const code = bodyString(body, oauthCallbackCodeParam(preset.oauth), 1_024)
    const stateToken = bodyString(body, 'state')
    const nonce = bodyString(body, 'nonce', 64)
    if (!code || !stateToken || !nonce) throw invalidState()
    const state = verifyOAuthState(stateToken, deps.oauth.stateSecret, deps.now())
    if (
      state.p !== GOOGLE_ANALYTICS_PROVIDER ||
      !safeEqual(state.u, userId) ||
      !safeEqual(state.n, nonce)
    )
      throw invalidState()
    const stateRepo = await authorizedWorkspace(deps, userId, state.w)

    const discovery = await googleDiscoveries.run(
      state.n,
      { workspaceId: state.w, userId, expiresAt: state.exp },
      deps.now(),
      async (stagedExchange, stageExchange) => {
        let exchange = stagedExchange
        if (!exchange) {
          exchange = await exchangeGenericTokens(
            deps,
            client,
            code,
            preset.oauth,
            {},
            state.scope,
            state.pkce ? oauthPkceVerifier(stateToken, deps.oauth!.stateSecret) : undefined,
          )
          await consumeState(stateRepo, state, deps.now())
          stageExchange(exchange)
        }
        let properties: GoogleAnalyticsPropertyDto[]
        try {
          properties = await listGoogleAnalyticsProperties({
            accessToken: exchange.tokens.accessToken,
            policy: deps.restEgress,
            ...(deps.restTransport ? { transport: deps.restTransport } : {}),
          })
        } catch {
          throw new HttpError(
            502,
            'GOOGLE_ANALYTICS_DISCOVERY_FAILED',
            'errors.oauthExchangeFailed',
          )
        }
        if (state.c !== undefined) {
          // A reconnect offers only the property this source already reads.
          const repo = await authorizedWorkspace(deps, userId, state.w)
          const { config } = await reconnectTarget(repo, state.c)
          const values = { ...(state.vals ?? {}), ...exchange.values }
          properties = properties.filter((property) => {
            try {
              const next = compileOAuthPresetWithContext(preset, {
                ...values,
                propertyId: property.propertyId,
              })
              return isSameSource(config, next.config)
            } catch {
              return false
            }
          })
          if (properties.length === 0)
            throw new HttpError(409, 'SOURCE_ACCOUNT_MISMATCH', 'errors.sourceAccountMismatch')
        }
        if (properties.length === 0)
          throw new HttpError(422, 'GOOGLE_ANALYTICS_NO_PROPERTIES', 'errors.validation', {
            propertyId: 'NOT_FOUND',
          })
        const selection = googleSelections.create(
          {
            workspaceId: state.w,
            userId,
            ...(state.c !== undefined ? { reconnectId: state.c } : {}),
            values: { ...(state.vals ?? {}), ...exchange.values },
            credentials: oauthCredentials(exchange.tokens),
            grantedScopes: exchange.grantedScopes,
            properties,
          },
          deps.now(),
        )
        return {
          workspaceId: state.w,
          selectionId: selection.selectionId,
          expiresAt: selection.expiresAt,
          properties,
        }
      },
    )
    return c.json<GoogleAnalyticsDiscoveryDto>(discovery)
  })

  app.post('/sources/oauth/google-analytics/select', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const selectionId = bodyString(body, 'selectionId', 128)
    const propertyId = bodyString(body, 'propertyId', 32)
    if (!selectionId || !propertyId || !/^[1-9]\d*$/.test(propertyId)) throw invalidSelection()
    const pending = googleSelections.peek(selectionId, userId, deps.now())
    if (!pending) throw invalidSelection()
    const repo = await authorizedWorkspace(deps, userId, pending.workspaceId)
    const grant = googleSelections.reserve(selectionId, userId, propertyId, deps.now())
    if (!grant) throw invalidSelection()
    const property = grant.properties.find((candidate) => candidate.propertyId === propertyId)
    if (!property) {
      googleSelections.release(selectionId, userId)
      throw invalidSelection()
    }

    try {
      const activated = grant.reconnectId
        ? await reconnectGenericPreset(
            repo,
            deps,
            GOOGLE_ANALYTICS_PROVIDER,
            grant.reconnectId,
            grant.credentials,
            { ...grant.values, propertyId },
            userId,
            {},
            grant.grantedScopes,
          )
        : await activateGenericPreset(
            repo,
            deps,
            GOOGLE_ANALYTICS_PROVIDER,
            grant.credentials,
            { ...grant.values, propertyId },
            userId,
            {},
            {
              displayName: googleAnalyticsDisplayName(property),
              connectionId: `conn_ga4_${selectionId}`,
              grantedScopes: grant.grantedScopes,
            },
          )
      if (!googleSelections.commit(selectionId, userId)) throw invalidSelection()
      return c.json<GoogleAnalyticsSelectedDto>(
        {
          workspaceId: grant.workspaceId,
          source: { ...activated.connection, jobId: activated.jobId, jobState: activated.jobState },
        },
        201,
      )
    } catch (error) {
      googleSelections.release(selectionId, userId)
      throw error
    }
  })

  app.get('/sources/oauth/airtable/discovery/:selectionId', async (c) => {
    const userId = await deps.requireUser(c)
    const id = c.req.param('selectionId')
    const pending = await airtableSelections.peek(id, userId, deps.now())
    if (!pending) throw invalidSelection()
    await authorizedWorkspace(deps, userId, pending.workspaceId)
    return c.json({
      workspaceId: pending.workspaceId,
      selectionId: id,
      expiresAt: new Date(pending.expiresAt).toISOString(),
      bases: pending.bases,
    })
  })

  app.get('/sources/oauth/airtable/discovery/:selectionId/tables/:baseId', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const id = c.req.param('selectionId')
    const baseId = c.req.param('baseId')
    const pending = await airtableSelections.peek(id, userId, deps.now())
    if (
      !pending ||
      !AIRTABLE_BASE_ID.test(baseId) ||
      !pending.bases.some((base) => base.id === baseId)
    )
      throw invalidSelection()
    await authorizedWorkspace(deps, userId, pending.workspaceId)
    let tables = pending.tables[baseId]
    if (!tables) {
      const token = pending.credentials[OAUTH_FIELDS.accessToken]
      if (!token) throw invalidSelection()
      tables = await listAirtableTables(
        {
          accessToken: token,
          policy: deps.restEgress,
          ...(deps.restTransport ? { transport: deps.restTransport } : {}),
        },
        baseId,
      ).catch(() => {
        throw new HttpError(502, 'AIRTABLE_DISCOVERY_FAILED', 'errors.oauthExchangeFailed')
      })
      if (!(await airtableSelections.rememberTables(id, userId, baseId, tables, deps.now())))
        throw invalidSelection()
    }
    return c.json({ selectionId: id, baseId, tables })
  })

  app.post('/sources/oauth/airtable/select', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const selectionId = bodyString(body, 'selectionId', 128)
    const baseId = bodyString(body, 'baseId', 64)
    const tableId = bodyString(body, 'tableId', 64)
    // Never infer 'deal' from an omitted entity: it corrupts CRM and revenue analytics.
    const entity = bodyString(body, 'entity', 32)
    const amountField =
      body['amountField'] === undefined ? undefined : bodyString(body, 'amountField', 64)
    const statusField =
      body['statusField'] === undefined ? undefined : bodyString(body, 'statusField', 64)
    if (
      !selectionId ||
      !baseId ||
      !tableId ||
      !entity ||
      !AIRTABLE_BASE_ID.test(baseId) ||
      !AIRTABLE_TABLE_ID.test(tableId) ||
      (body['amountField'] !== undefined && !amountField) ||
      (body['statusField'] !== undefined && !statusField) ||
      ![
        'opportunity',
        'order',
        'lead',
        'customer',
        'booking',
        'product_or_service',
        'external_task',
      ].includes(entity)
    )
      throw invalidSelection()
    const pending = await airtableSelections.peek(selectionId, userId, deps.now())
    if (!pending) throw invalidSelection()
    const repo = await authorizedWorkspace(deps, userId, pending.workspaceId)
    const grant = await airtableSelections.reserve(selectionId, userId, baseId, tableId, deps.now())
    if (!grant) throw invalidSelection()
    try {
      const table = grant.tables[baseId]?.find((item) => item.id === tableId)
      if (!airtableFieldMappingAuthorized(table, entity, amountField, statusField))
        throw invalidSelection()
      const workspace = await repo.getWorkspace()
      const labelField = airtablePrimaryLabelField(table)
      const values = {
        baseId,
        tableId,
        entity,
        currency: workspace.baseCurrency,
        ...(labelField ? { labelField } : {}),
        ...(amountField ? { amountField } : {}),
        ...(statusField ? { statusField } : {}),
      }
      const activate = async () => {
        await grant.paceProbe(baseId)
        // A previous table in this consent may already have refreshed the
        // single-use Airtable token family. Never reuse the stale initial
        // callback credential when selecting another table individually.
        const member =
          !grant.reconnectId &&
          (await repo.listConnections()).find(
            (connection) =>
              connection.workspaceId === repo.workspaceId &&
              connection.health.status !== 'disconnected' &&
              connection.providerKey === 'rest-api' &&
              connection.config?.['template'] === AIRTABLE_PROVIDER &&
              connection.config?.['oauthGrantId'] === grant.sharedOauthGrantId,
          )
        const currentCredentials = member
          ? await deps.runtime.credentialStore(repo, member).load()
          : grant.credentials
        return grant.reconnectId
          ? await reconnectGenericPreset(
              repo,
              deps,
              AIRTABLE_PROVIDER,
              grant.reconnectId,
              currentCredentials,
              values,
              userId,
              {},
              grant.grantedScopes,
            )
          : await activateGenericPreset(
              repo,
              deps,
              AIRTABLE_PROVIDER,
              currentCredentials,
              values,
              userId,
              {},
              {
                displayName:
                  'Airtable · ' +
                  (grant.bases.find((base) => base.id === baseId)?.name ?? 'Base') +
                  ' / ' +
                  (grant.tables[baseId]?.find((table) => table.id === tableId)?.name ?? 'Table'),
                grantedScopes: grant.grantedScopes,
                sharedOauthGrantId: grant.sharedOauthGrantId,
              },
            )
      }
      const activated = await settleConnectAttempt(repo, grant.attemptId, deps.now, activate, true)
      if (!(await airtableSelections.commit(selectionId, userId, grant.reservationKey)))
        throw invalidSelection()
      return c.json(
        {
          workspaceId: grant.workspaceId,
          source: { ...activated.connection, jobId: activated.jobId, jobState: activated.jobState },
        },
        201,
      )
    } catch (error) {
      await airtableSelections.release(selectionId, userId, undefined, grant.reservationKey)
      throw error
    }
  })

  // A single consent can authorize several already-discovered Airtable tables. Each table
  // remains a distinct source with its own sync, dedup index and explicit entity mapping.
  app.post('/sources/oauth/airtable/select-batch', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const selectionId = bodyString(body, 'selectionId', 128)
    const raw = body['tables']
    // Only a bounded chunk goes over the wire; additional chunks reuse this
    // owner's same unexpired OAuth consent, token family and selected table metadata.
    const keepSelectionOpen = body['keepOpen']
    if (keepSelectionOpen !== undefined && typeof keepSelectionOpen !== 'boolean')
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    if (!selectionId || !Array.isArray(raw) || raw.length < 1 || raw.length > 20)
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')

    const selected = raw.map(
      (
        value,
      ): {
        baseId: string
        tableId: string
        entity: string
        amountField?: string
        statusField?: string
      } | null => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return null
        const table = value as Record<string, unknown>
        if (
          typeof table['baseId'] !== 'string' ||
          !AIRTABLE_BASE_ID.test(table['baseId']) ||
          typeof table['tableId'] !== 'string' ||
          !AIRTABLE_TABLE_ID.test(table['tableId']) ||
          typeof table['entity'] !== 'string' ||
          (table['amountField'] !== undefined &&
            (typeof table['amountField'] !== 'string' ||
              !AIRTABLE_FIELD_ID.test(table['amountField']))) ||
          (table['statusField'] !== undefined &&
            (typeof table['statusField'] !== 'string' ||
              !AIRTABLE_FIELD_ID.test(table['statusField']))) ||
          ![
            'opportunity',
            'order',
            'lead',
            'customer',
            'booking',
            'product_or_service',
            'external_task',
          ].includes(table['entity'])
        )
          return null
        return {
          baseId: table['baseId'],
          tableId: table['tableId'],
          entity: table['entity'],
          ...(typeof table['amountField'] === 'string'
            ? { amountField: table['amountField'] }
            : {}),
          ...(typeof table['statusField'] === 'string'
            ? { statusField: table['statusField'] }
            : {}),
        }
      },
    )
    if (selected.some((item) => item === null))
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    const entries = selected.filter((item): item is NonNullable<typeof item> => item !== null)
    const pending = await airtableSelections.peek(selectionId, userId, deps.now())
    if (!pending) throw invalidSelection()
    const repo = await authorizedWorkspace(deps, userId, pending.workspaceId)
    if (
      entries.some(
        ({ baseId, tableId, entity, amountField, statusField }) =>
          !airtableFieldMappingAuthorized(
            pending.tables[baseId]?.find((table) => table.id === tableId),
            entity,
            amountField,
            statusField,
          ),
      )
    )
      throw invalidSelection()
    // Renewals must target a single existing dataset. Batch activation never mutates that source.
    if (pending.reconnectId) throw invalidSelection()
    const grant = await airtableSelections.reserveBatch(selectionId, userId, entries, deps.now())
    if (!grant) throw invalidSelection()

    const results: Array<{
      baseId: string
      tableId: string
      status: 'connected' | 'already_connected' | 'failed'
      sourceId?: string
      code?: string
    }> = []
    let firstSourceId: string | null = null
    let reportedTypeError = false
    let reportedOpaqueFailure = false
    // The shared grant ID is stable across independently handled chunks and
    // retries; actual provider reads use the PostgreSQL per-base rate gate.
    const sharedOauthGrantId = grant.sharedOauthGrantId
    try {
      // A failed workspace read must still release the fenced reservation.
      const workspace = await repo.getWorkspace()
      // The OAuth selection is user-bound and every request is limited to
      // 20 provider-authorized tables; across requests the same grant may
      // own more sources without multiplying refresh token writes.
      for (const { baseId, tableId, entity, amountField, statusField } of entries) {
        let activationPhase: AirtableBatchActivationPhase = 'duplicate'
        // A large batch may take longer than the initial crash-recovery lease.
        // A lost fence must STOP the old owner from creating further sources.
        if (
          !(await airtableSelections.renewLease(
            selectionId,
            userId,
            grant.reservationKey,
            deps.now(),
          ))
        )
          throw invalidSelection()
        try {
          // The durable PostgreSQL unique index prevents races; this read also makes
          // the result truthful in memory/test stores and before probing a duplicate.
          const resourcePath = `/${baseId}/${tableId}`
          const alreadyConnected = (await repo.listConnections()).some((connection) => {
            if (connection.health.status === 'disconnected') return false
            const config = connection.config
            return (
              config?.['template'] === AIRTABLE_PROVIDER &&
              Array.isArray(config['resources']) &&
              config['resources'].some(
                (resource) =>
                  resource !== null &&
                  typeof resource === 'object' &&
                  !Array.isArray(resource) &&
                  (resource as { path?: unknown }).path === resourcePath,
              )
            )
          })
          if (alreadyConnected) {
            results.push({
              baseId,
              tableId,
              status: 'already_connected',
              code: 'SOURCE_ALREADY_CONNECTED',
            })
            continue
          }
          const authorizedTable = grant.tables[baseId]?.find((table) => table.id === tableId)
          const labelField = airtablePrimaryLabelField(authorizedTable)
          // Do not trigger the provider's per-base 429 lockout during a multi-table consent.
          // Any actual 429 still surfaces as SOURCE_RATE_LIMITED; never fake success.
          await grant.paceProbe(baseId)
          // This consent's token may already have rotated in an earlier source.
          // Reuse the current encrypted grant family rather than the stale
          // token retained in the ten-minute OAuth selection.
          const grantMember = (await repo.listConnections()).find(
            (connection) =>
              connection.workspaceId === repo.workspaceId &&
              connection.health.status !== 'disconnected' &&
              connection.providerKey === 'rest-api' &&
              connection.config?.['template'] === AIRTABLE_PROVIDER &&
              connection.config?.['oauthGrantId'] === sharedOauthGrantId,
          )
          activationPhase = 'credentials'
          const currentGrantCredentials = grantMember
            ? await deps.runtime.credentialStore(repo, grantMember).load()
            : grant.credentials
          activationPhase = 'probe'
          const activated = await activateGenericPreset(
            repo,
            deps,
            AIRTABLE_PROVIDER,
            currentGrantCredentials,
            {
              baseId,
              tableId,
              entity,
              currency: workspace.baseCurrency,
              ...(labelField ? { labelField } : {}),
              ...(amountField ? { amountField } : {}),
              ...(statusField ? { statusField } : {}),
            },
            userId,
            {},
            {
              displayName:
                'Airtable · ' +
                (grant.bases.find((base) => base.id === baseId)?.name ?? 'Base') +
                ' / ' +
                (grant.tables[baseId]?.find((table) => table.id === tableId)?.name ?? 'Table'),
              grantedScopes: grant.grantedScopes,
              sharedOauthGrantId,
              onPhase: (phase) => {
                activationPhase = phase
              },
              // validateRestDraft normally normalizes read errors into DraftError.
              // Observe the original cause here before that loss of information.
              onProbeFailure: (failure) => {
                const inner = airtableBatchTypeErrorDiagnostic(failure, 'probe')
                if (inner && !reportedTypeError) {
                  reportedTypeError = true
                  console.error('[api] airtable.batch probe TypeError', inner)
                }
              },
            },
          )
          firstSourceId ??= activated.connection.id
          results.push({ baseId, tableId, status: 'connected', sourceId: activated.connection.id })
        } catch (error) {
          // The per-row catch suppresses the global error logger. Capture the first
          // unexpected TypeError's source location, never token/provider payload data.
          const diagnostic = airtableBatchTypeErrorDiagnostic(error, activationPhase)
          if (diagnostic && !reportedTypeError) {
            reportedTypeError = true
            console.error('[api] airtable.batch activation TypeError', diagnostic)
          }
          // Core's normalized HttpError codes are explicitly safe diagnostic IDs.
          // Never expose arbitrary Error.message, token, provider response or raw fields.
          // Hiding MAPPING_INVALID / SOURCE_* here made all Airtable failures indistinguishable.
          const code = airtableBatchPublicErrorCode(error)
          if (code === 'SOURCE_CONNECT_FAILED' && !reportedOpaqueFailure) {
            reportedOpaqueFailure = true
            console.error('[api] airtable.batch opaque failure', {
              phase: activationPhase,
              ...airtableBatchFailureClass(error),
            })
          }
          results.push({
            baseId,
            tableId,
            status: code === 'SOURCE_ALREADY_CONNECTED' ? 'already_connected' : 'failed',
            code,
          })
        }
      }
      const failures = results.filter((result) => result.status === 'failed')
      if (grant.attemptId) {
        if (failures.length > 0) {
          const sharedCode =
            failures[0]?.code && failures.every((result) => result.code === failures[0]?.code)
          await repo.transitionConnectAttempt(grant.attemptId, {
            // Authorization is valid, but at least one selected table still needs recovery.
            state: 'WAITING_PROVIDER_AUTH',
            at: deps.now().toISOString(),
            failureCode: sharedCode ? failures[0]!.code! : 'SOURCE_CONNECT_FAILED',
          })
        } else if (keepSelectionOpen !== true) {
          // The caller explicitly marks non-final chunks. Completing this attempt
          // here would hide tables that are not yet sent from a larger selection.
          const firstSelected = entries[0]
          const existing =
            firstSelected &&
            (await repo.listConnections()).find(
              (connection) =>
                connection.health.status !== 'disconnected' &&
                connection.config?.['template'] === AIRTABLE_PROVIDER &&
                Array.isArray(connection.config['resources']) &&
                connection.config['resources'].some(
                  (resource) =>
                    resource !== null &&
                    typeof resource === 'object' &&
                    !Array.isArray(resource) &&
                    (resource as { path?: unknown }).path ===
                      '/' + firstSelected.baseId + '/' + firstSelected.tableId,
                ),
            )
          const completeSourceId = firstSourceId ?? existing?.id
          if (!completeSourceId) throw invalidSelection()
          await repo.transitionConnectAttempt(grant.attemptId, {
            state: 'COMPLETED_AUTHORIZED',
            at: deps.now().toISOString(),
            connectionId: completeSourceId,
          })
        }
      }
      // Partial success retains the same OAuth grant and original TTL. A second
      // request sees completed datasets as already_connected, without duplicates.
      if (failures.length > 0 || keepSelectionOpen === true) {
        // A large selection must not expire while successive chunks are creating
        // real sources. A wholly failed or duplicate-only chunk never renews consent.
        const progressAt = results.some((result) => result.status === 'connected')
          ? deps.now()
          : undefined
        if (
          !(await airtableSelections.release(selectionId, userId, progressAt, grant.reservationKey))
        )
          throw invalidSelection()
      } else if (!(await airtableSelections.commit(selectionId, userId, grant.reservationKey))) {
        throw invalidSelection()
      }
      return c.json(
        {
          workspaceId: grant.workspaceId,
          results,
          connected: results.filter((r) => r.status === 'connected').length,
        },
        results.some((r) => r.status !== 'connected') ? 207 : 201,
      )
    } catch (error) {
      // A post-activation bookkeeping failure must not discard progress when
      // a retry still needs the original OAuth grant and token family.
      await airtableSelections.release(
        selectionId,
        userId,
        results.some((result) => result.status === 'connected') ? deps.now() : undefined,
        grant.reservationKey,
      )
      throw error
    }
  })

  app.get('/sources/oauth/yandex_metrica/discovery/:selectionId', async (c) => {
    const userId = await deps.requireUser(c)
    const id = c.req.param('selectionId')
    const pending = metricaSelections.peek(id, userId, deps.now())
    if (!pending) throw invalidSelection()
    await authorizedWorkspace(deps, userId, pending.workspaceId)
    return c.json({
      workspaceId: pending.workspaceId,
      selectionId: id,
      expiresAt: new Date(pending.expiresAt).toISOString(),
      counters: pending.counters,
    })
  })

  app.post('/sources/oauth/yandex_metrica/select', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const selectionId = bodyString(body, 'selectionId', 128)
    const counterId = bodyString(body, 'counterId', 24)
    if (!selectionId || !counterId || !/^[1-9][0-9]{0,19}$/.test(counterId))
      throw invalidSelection()
    const pending = metricaSelections.peek(selectionId, userId, deps.now())
    if (!pending) throw invalidSelection()
    const repo = await authorizedWorkspace(deps, userId, pending.workspaceId)
    const grant = metricaSelections.reserve(selectionId, userId, counterId, deps.now())
    if (!grant) throw invalidSelection()
    try {
      const values = { counterId, currency: 'RUB' }
      const activate = async () =>
        grant.reconnectId
          ? await reconnectGenericPreset(
              repo,
              deps,
              METRICA_PROVIDER,
              grant.reconnectId,
              grant.credentials,
              values,
              userId,
              {},
              grant.grantedScopes,
            )
          : await activateGenericPreset(
              repo,
              deps,
              METRICA_PROVIDER,
              grant.credentials,
              values,
              userId,
              {},
              {
                displayName:
                  'Яндекс Метрика · ' +
                  (grant.counters.find((counter) => counter.id === counterId)?.name ?? 'Счётчик') +
                  ' · ' +
                  counterId,
                grantedScopes: grant.grantedScopes,
              },
            )
      const activated = await settleConnectAttempt(repo, grant.attemptId, deps.now, activate)
      if (!metricaSelections.commit(selectionId, userId)) throw invalidSelection()
      return c.json(
        {
          workspaceId: grant.workspaceId,
          source: { ...activated.connection, jobId: activated.jobId, jobState: activated.jobState },
        },
        201,
      )
    } catch (error) {
      metricaSelections.release(selectionId, userId)
      throw error
    }
  })

  app.post('/sources/oauth/:provider/complete', async (c) => {
    const userId = await deps.requireUser(c)
    if (!limiter.allow(userId)) throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const provider = c.req.param('provider')
    if (!isProvider(provider))
      throw new HttpError(404, 'OAUTH_PROVIDER_NOT_FOUND', 'errors.notFound')
    if (provider === GOOGLE_ANALYTICS_PROVIDER)
      throw new HttpError(409, 'OAUTH_SELECTION_REQUIRED', 'errors.validation')
    const client = clientFor(provider)
    if (!client || !deps.oauth)
      throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.oauthNotConfigured')
    const body = await jsonObject(c)
    const preset = SPECIAL.has(provider) ? undefined : oauthPreset(provider)
    const code = bodyString(body, oauthCallbackCodeParam(preset?.oauth), 1_024)
    const stateToken = bodyString(body, 'state')
    const nonce = bodyString(body, 'nonce', 64)
    if (!code || !stateToken || !nonce) throw invalidState()
    const state = verifyOAuthState(stateToken, deps.oauth.stateSecret, deps.now())
    if (state.p !== provider || !safeEqual(state.u, userId) || !safeEqual(state.n, nonce))
      throw invalidState()
    const repo = await authorizedWorkspace(deps, userId, state.w)
    const spec = oauthProviderSpec(provider)
    if (spec.verifyCallback) {
      const rawParams = body['params']
      if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams))
        throw invalidState()
      const params = rawParams as Readonly<Record<string, unknown>>
      if (Object.values(params).some((value) => typeof value !== 'string')) throw invalidState()
      if (
        !spec.verifyCallback({
          code,
          state: stateToken,
          params: params as Readonly<Record<string, string>>,
          values: state.vals ?? {},
          clientSecret: client.clientSecret,
          now: deps.now(),
        })
      )
        throw invalidState()
    }
    await consumeState(repo, state, deps.now())

    // Airtable consent precedes choosing a base/table. Do not guess an authorized dataset
    // or activate a source until the same user selects it from the server-fetched metadata.
    if (provider === AIRTABLE_PROVIDER) {
      try {
        const exchange = await exchangeGenericTokens(
          deps,
          client,
          code,
          preset?.oauth,
          {},
          state.scope,
          state.pkce ? oauthPkceVerifier(stateToken, deps.oauth.stateSecret) : undefined,
        )
        const bases = await listAirtableBases({
          accessToken: exchange.tokens.accessToken,
          policy: deps.restEgress,
          ...(deps.restTransport ? { transport: deps.restTransport } : {}),
        }).catch(() => {
          throw new HttpError(502, 'AIRTABLE_DISCOVERY_FAILED', 'errors.oauthExchangeFailed')
        })
        if (!bases.length) throw new HttpError(422, 'AIRTABLE_NO_BASES', 'errors.validation')
        const selection = await airtableSelections.create(
          {
            workspaceId: state.w,
            userId,
            ...(state.c ? { reconnectId: state.c } : {}),
            ...(state.a ? { attemptId: state.a } : {}),
            credentials: oauthCredentials(exchange.tokens),
            grantedScopes: exchange.grantedScopes,
            bases,
          },
          deps.now(),
        )
        return c.json({ workspaceId: state.w, ...selection, bases }, 200)
      } catch (error) {
        // A consumed OAuth state must never leave an owned Smart Connect attempt
        // misleadingly WAITING_PROVIDER_AUTH after token exchange/metadata failure.
        // Only the signed, actor-bound attempt supplied on /start may be updated.
        if (state.a) {
          await repo
            .transitionConnectAttempt(state.a, {
              state: 'FAILED',
              at: deps.now().toISOString(),
              failureCode:
                error instanceof HttpError ? error.code.slice(0, 64) : 'OAUTH_EXCHANGE_FAILED',
            })
            .catch(() => undefined)
        }
        throw error
      }
    }

    // Metrica needs a counter id to read statistics. Discover named counters only after
    // Yandex consent, never ask for a raw id or OAuth token on the first screen.
    if (provider === METRICA_PROVIDER) {
      try {
        const exchange = await exchangeGenericTokens(
          deps,
          client,
          code,
          preset?.oauth,
          {},
          state.scope,
          state.pkce ? oauthPkceVerifier(stateToken, deps.oauth.stateSecret) : undefined,
        )
        const token = exchange.tokens.accessToken
        const counters = await listYandexMetricaCounters({
          accessToken: token,
          policy: deps.restEgress,
          ...(deps.restTransport ? { transport: deps.restTransport } : {}),
        }).catch(() => {
          throw new HttpError(502, 'METRICA_DISCOVERY_FAILED', 'errors.oauthExchangeFailed')
        })
        if (!counters.length) throw new HttpError(422, 'METRICA_NO_COUNTERS', 'errors.validation')
        const selection = metricaSelections.create(
          {
            workspaceId: state.w,
            userId,
            ...(state.c ? { reconnectId: state.c } : {}),
            ...(state.a ? { attemptId: state.a } : {}),
            credentials: oauthCredentials(exchange.tokens),
            grantedScopes: exchange.grantedScopes,
            counters,
          },
          deps.now(),
        )
        return c.json({ workspaceId: state.w, ...selection, counters }, 200)
      } catch (error) {
        if (state.a)
          await repo
            .transitionConnectAttempt(state.a, {
              state: 'FAILED',
              at: deps.now().toISOString(),
              failureCode:
                error instanceof HttpError ? error.code.slice(0, 64) : 'OAUTH_EXCHANGE_FAILED',
            })
            .catch(() => undefined)
        throw error
      }
    }

    const stateSecret = deps.oauth.stateSecret
    const activate = async () =>
      provider === 'amocrm' || provider === 'kommo'
        ? await completeAmo(
            repo,
            deps,
            provider,
            client,
            code,
            bodyString(body, 'referer', 255),
            userId,
          )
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
          : await completeGeneric(
              repo,
              deps,
              provider,
              client,
              code,
              state,
              body,
              userId,
              state.pkce ? oauthPkceVerifier(stateToken, stateSecret) : undefined,
            )
    const activated = await settleConnectAttempt(repo, state.a, deps.now, activate)
    return c.json<OAuthCompletedDto>(
      {
        workspaceId: state.w,
        source: { ...activated.connection, jobId: activated.jobId, jobState: activated.jobState },
      },
      201,
    )
  })
}

/**
 * The Smart Connect attempt a consent start belongs to, if the site sent one: it must be this
 * user's, for this provider and reconnect target, and still waiting for the provider.
 */
async function waitingAttemptFor(
  repo: WorkspaceRepository,
  raw: unknown,
  expected: { provider: string; userId: string; reconnectId: string | undefined; now: Date },
): Promise<string | undefined> {
  if (raw === undefined || raw === null) return undefined
  const invalid = () =>
    new HttpError(409, 'CONNECT_ATTEMPT_INVALID', 'errors.connectAttemptInvalid')
  if (typeof raw !== 'string' || raw.length > 100) throw invalid()
  const attempt = await repo.getConnectAttempt(raw)
  if (
    !attempt ||
    attempt.actorId !== expected.userId ||
    attempt.providerId !== expected.provider ||
    (attempt.targetConnectionId ?? undefined) !== expected.reconnectId ||
    effectiveAttemptState(attempt, expected.now) !== 'WAITING_PROVIDER_AUTH'
  )
    throw invalid()
  return attempt.id
}

/** Records the consent outcome on its attempt; the live connection is never touched on failure. */
async function settleConnectAttempt<T extends { connection: { id: string } }>(
  repo: WorkspaceRepository,
  attemptId: string | undefined,
  now: () => Date,
  activate: () => Promise<T>,
  preserveAirtableSelectionOnFailure = false,
): Promise<T> {
  if (!attemptId) return activate()
  let activated: T
  try {
    activated = await activate()
  } catch (error) {
    // A rejected Airtable table read is a failure of the current selection, not
    // an expired/consumed OAuth grant. Keep the existing bounded grant retryable.
    const retryable =
      preserveAirtableSelectionOnFailure &&
      error instanceof HttpError &&
      /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    await repo.transitionConnectAttempt(attemptId, {
      state: retryable ? 'WAITING_PROVIDER_AUTH' : 'FAILED',
      at: now().toISOString(),
      failureCode: error instanceof HttpError ? error.code.slice(0, 64) : 'INTERNAL_ERROR',
    })
    throw error
  }
  await repo.transitionConnectAttempt(attemptId, {
    state: 'COMPLETED_AUTHORIZED',
    at: now().toISOString(),
    connectionId: activated.connection.id,
  })
  return activated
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
  scope?: string,
  pkceVerifier?: string,
  values: Readonly<Record<string, string>> = {},
): string {
  const spec = oauthProviderSpec(provider)
  const resolved = spec.resolveAccount?.(values)
  if (spec.resolveAccount && !resolved) throw invalidState()
  const url = new URL(resolved?.authorizeUrl ?? spec.authorizeUrl!)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', client.clientId)
  url.searchParams.set('redirect_uri', client.redirectUri)
  url.searchParams.set('state', state)
  if (scope) url.searchParams.set('scope', scope)
  for (const [k, v] of Object.entries(spec.authorizeParams ?? {})) url.searchParams.set(k, v)
  if (pkceVerifier) {
    url.searchParams.set('code_challenge', oauthPkceChallenge(pkceVerifier))
    url.searchParams.set('code_challenge_method', 'S256')
  }
  return url.toString()
}

async function exchangeGenericTokens(
  deps: OAuthRouteDeps,
  client: OAuthClientConfig,
  code: string,
  oauth?: OAuthPresetConfig,
  context: Readonly<Record<string, string>> = {},
  requestedScope?: string,
  pkceVerifier?: string,
): Promise<{
  tokens: OAuthTokens
  values: Record<string, string>
  tokenUrl: string
  grantedScopes: string[]
}> {
  let tokenUrl: string
  try {
    tokenUrl = oauthTokenEndpoint(client, oauth, context)
  } catch {
    throw exchangeFailed()
  }
  const exchange = buildAuthorizationCodeRequest(client, oauth, code, pkceVerifier)
  const url = new URL(tokenUrl)
  const json = client.tokenRequest === 'json'
  const form = client.tokenRequest === 'form'
  if (!json && !form)
    for (const [key, value] of Object.entries(exchange.params)) url.searchParams.set(key, value)
  try {
    const response = await (deps.restTransport ?? safeGetJson)({
      url,
      ...(json
        ? { method: 'POST' as const, body: JSON.stringify(exchange.params) }
        : form
          ? {
              method: 'POST' as const,
              contentType: 'form' as const,
              body: new URLSearchParams(exchange.params).toString(),
            }
          : {}),
      headers: { accept: 'application/json', ...exchange.headers },
      policy: deps.restEgress,
      timeoutMs: 15_000,
    })
    if (response.status !== 200) throw exchangeFailed()
    const grantedScopes = oauthGrantedScopes(response.body, requestedScope)
    if (oauth?.authorize?.requireGrantedScopes) {
      const required = (requestedScope ?? '').split(/[\s,]+/).filter(Boolean)
      if (!required.length || required.some((scope) => !grantedScopes.includes(scope)))
        throw exchangeFailed()
    }
    let tokens = oauthTokensFromPresetResponse(oauth, response.body, deps.now())
    const upgrade = oauth?.tokenUpgrade
    if (upgrade) {
      // Meta: the code yields a short-lived token; the same endpoint trades it for a ~60-day one.
      const longer = new URL(tokenUrl)
      longer.searchParams.set('grant_type', upgrade.grantType)
      longer.searchParams.set('client_id', client.clientId)
      longer.searchParams.set('client_secret', client.clientSecret)
      longer.searchParams.set(upgrade.tokenParam, tokens.accessToken)
      const upgraded = await (deps.restTransport ?? safeGetJson)({
        url: longer,
        headers: { accept: 'application/json' },
        policy: deps.restEgress,
        timeoutMs: 15_000,
      })
      if (upgraded.status !== 200) throw exchangeFailed()
      tokens = oauthTokensFromPresetResponse(oauth, upgraded.body, deps.now())
    }
    return {
      tokens,
      values: oauthTokenResponseValues(oauth, response.body),
      tokenUrl,
      grantedScopes,
    }
  } catch (error) {
    if (error instanceof HttpError || error instanceof RestHttpError || isConnectorError(error))
      throw exchangeFailed()
    throw error
  }
}

type GenericActivationOptions = {
  displayName?: string
  connectionId?: string
  grantedScopes?: readonly string[]
  /** Internal server-generated Airtable OAuth token family, never client input. */
  sharedOauthGrantId?: string
  onPhase?: (phase: 'probe' | 'persistence') => void
  onProbeFailure?: (error: unknown) => void
}

async function activateGenericPreset(
  repo: Awaited<ReturnType<OAuthRouteDeps['runtime']['store']['forWorkspace']>>,
  deps: OAuthRouteDeps,
  provider: OAuthProviderId,
  credentials: Record<string, string>,
  values: Record<string, string>,
  actorId: string,
  context: Record<string, string> = {},
  options: GenericActivationOptions = {},
): Promise<ActivatedSourceDto> {
  options.onPhase?.('probe')
  const { preset, draft } = await probeGenericPreset(
    deps,
    provider,
    credentials,
    values,
    context,
    repo,
    options.onProbeFailure,
  )
  options.onPhase?.('persistence')
  return activateRestSource(repo, deps, {
    draft,
    secrets: {},
    credentials,
    displayName: options.displayName ?? preset.name,
    links: [],
    actorId,
    category: CONNECTION_CATEGORY[preset.category] as ConnectionCategory,
    ...(options.grantedScopes ? { grantedScopes: options.grantedScopes } : {}),
    ...(options.connectionId ? { connectionId: options.connectionId } : {}),
    ...(options.sharedOauthGrantId ? { sharedOauthGrantId: options.sharedOauthGrantId } : {}),
  })
}

/**
 * New consent for a source that already exists: the grant must reach the same account and
 * datasets, then only the stored tokens change and a verification sync is queued.
 */
/**
 * New OAuth consent must prove access to every member of the old Airtable
 * rotating-token family BEFORE any existing encrypted credential is replaced.
 * Fixed official provider origin and stored exact dataset paths only.
 */
async function verifyAirtableGroupConsent(
  deps: OAuthRouteDeps,
  credentials: Record<string, string>,
  members: readonly { id: string; config?: Record<string, unknown> }[],
): Promise<void> {
  const token = credentials[OAUTH_FIELDS.accessToken]
  if (!token) throw new HttpError(422, 'SOURCE_AUTH_INVALID', 'errors.validation')
  const byBase = new Map<string, Set<string>>()
  for (const member of members) {
    const resources = member.config?.['resources']
    const path =
      Array.isArray(resources) &&
      resources.length === 1 &&
      resources[0] &&
      typeof resources[0] === 'object'
        ? (resources[0] as Record<string, unknown>)['path']
        : null
    const pair =
      typeof path === 'string' ? path.match(/^\/(app[A-Za-z0-9]{14})\/(tbl[A-Za-z0-9]{14})$/) : null
    if (!pair || !pair[1] || !pair[2])
      throw new HttpError(409, 'SOURCE_GROUP_RECONNECT_REQUIRED', 'errors.conflict')
    if (!byBase.has(pair[1])) byBase.set(pair[1], new Set())
    byBase.get(pair[1])!.add(pair[2])
  }
  const pace = createAirtableBatchPacer()
  const transport = deps.restTransport ?? safeGetJson
  for (const [baseId, tables] of byBase) {
    let authorized: Awaited<ReturnType<typeof listAirtableTables>>
    try {
      authorized = await listAirtableTables(
        {
          accessToken: token,
          policy: deps.restEgress,
          ...(deps.restTransport ? { transport: deps.restTransport } : {}),
        },
        baseId,
      )
    } catch (error) {
      if (error instanceof AirtableMetadataHttpError) {
        if (error.status === 401)
          throw new HttpError(422, 'SOURCE_AUTH_INVALID', 'errors.validation')
        if (error.status === 403)
          throw new HttpError(422, 'SOURCE_AUTH_SCOPE_MISSING', 'errors.validation')
        if (error.status === 429)
          throw new HttpError(429, 'SOURCE_RATE_LIMITED', 'errors.rateLimited')
        throw new HttpError(502, 'SOURCE_PROVIDER_UNAVAILABLE', 'errors.validation')
      }
      if (error instanceof Error && error.message === 'AIRTABLE_METADATA_INVALID')
        throw new HttpError(422, 'SOURCE_PROVIDER_SCHEMA_CHANGED', 'errors.validation')
      throw new HttpError(502, 'SOURCE_PROVIDER_UNAVAILABLE', 'errors.validation')
    }
    if ([...tables].some((tableId) => !authorized.some((table) => table.id === tableId)))
      throw new HttpError(422, 'SOURCE_AUTH_SCOPE_MISSING', 'errors.validation')
    for (const tableId of tables) {
      await pace(baseId)
      let response: Awaited<ReturnType<typeof transport>>
      try {
        response = await transport({
          url: new URL('https://api.airtable.com/v0/' + baseId + '/' + tableId + '?maxRecords=1'),
          headers: { authorization: 'Bearer ' + token, accept: 'application/json' },
          policy: deps.restEgress,
          timeoutMs: 15_000,
        })
      } catch {
        throw new HttpError(502, 'SOURCE_PROVIDER_UNAVAILABLE', 'errors.validation')
      }
      if (response.status === 401)
        throw new HttpError(422, 'SOURCE_AUTH_INVALID', 'errors.validation')
      if (response.status === 403)
        throw new HttpError(422, 'SOURCE_AUTH_SCOPE_MISSING', 'errors.validation')
      if (response.status === 429)
        throw new HttpError(429, 'SOURCE_RATE_LIMITED', 'errors.rateLimited')
      if (response.status !== 200)
        throw new HttpError(502, 'SOURCE_PROVIDER_UNAVAILABLE', 'errors.validation')
      const payload = response.body
      if (
        !payload ||
        typeof payload !== 'object' ||
        Array.isArray(payload) ||
        !Array.isArray((payload as Record<string, unknown>)['records'])
      )
        throw new HttpError(422, 'SOURCE_PROVIDER_SCHEMA_CHANGED', 'errors.validation')
    }
  }
}

async function reconnectGenericPreset(
  repo: Awaited<ReturnType<OAuthRouteDeps['runtime']['store']['forWorkspace']>>,
  deps: OAuthRouteDeps,
  provider: OAuthProviderId,
  connectionId: string,
  credentials: Record<string, string>,
  values: Record<string, string>,
  actorId: string,
  context: Record<string, string> = {},
  grantedScopes?: readonly string[],
): Promise<ActivatedSourceDto> {
  const { connection, config } = await reconnectTarget(repo, connectionId)
  const { draft } = await probeGenericPreset(deps, provider, credentials, values, context, repo)
  assertSameSource(config, draft.config)
  if (
    provider === AIRTABLE_PROVIDER &&
    airtableGroupRequiresBatchReconnect(connection, await repo.listConnections())
  ) {
    const grantId = connection.config?.['oauthGrantId']
    const members = (await repo.listConnections()).filter(
      (member) =>
        member.workspaceId === repo.workspaceId &&
        member.health.status !== 'disconnected' &&
        member.providerKey === connection.providerKey &&
        member.config?.['template'] === 'airtable' &&
        member.config?.['oauthGrantId'] === grantId,
    )
    await verifyAirtableGroupConsent(deps, credentials, members)
    return replaceAirtableGrantCredentials(
      repo,
      deps,
      connection,
      members.map((member) => member.id),
      credentials,
      actorId,
      grantedScopes,
    )
  }
  const result = await replaceSourceCredentials(
    repo,
    deps,
    connection,
    config,
    credentials,
    actorId,
    grantedScopes,
  )
  return { connection: result.connection, jobId: result.jobId, jobState: result.jobState }
}

/** Compiles the catalog preset on `oauth2` and probes it live with the consented tokens. */
async function probeGenericPreset(
  deps: OAuthRouteDeps,
  provider: OAuthProviderId,
  credentials: Record<string, string>,
  values: Record<string, string>,
  context: Record<string, string>,
  repo: WorkspaceRepository,
  onProbeFailure?: (error: unknown) => void,
) {
  const preset = oauthPreset(provider)
  if (!preset) throw exchangeFailed()
  const compiled = (() => {
    try {
      return compileOAuthPresetWithContext(preset, values, context)
    } catch (error) {
      return sourceError(error)
    }
  })()
  // OAuth first-page probes must share the worker's cross-process per-base
  // request budget; a per-consent 300ms pacer cannot protect two owners.
  const transport =
    provider === AIRTABLE_PROVIDER
      ? {
          transport: airtableProbeTransport(
            repo,
            deps.restTransport ?? safeGetJson,
            onProbeFailure,
          ),
        }
      : deps.restTransport
        ? { transport: deps.restTransport }
        : {}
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
      ...(onProbeFailure ? { onValidationProbeError: onProbeFailure } : {}),
    },
  ).catch((error: unknown) => {
    if (error instanceof DraftError) {
      const code =
        provider === AIRTABLE_PROVIDER
          ? airtableProbePublicErrorCode(error.errors)
          : provider === 'yandex-direct'
            ? yandexDirectProbePublicErrorCode(error.errors)
            : null
      if (code) throw new HttpError(422, code, 'errors.validation')
    }
    return sourceError(error)
  })
  assertDraftValid(draft)
  return { preset, draft }
}

/**
 * Generic authorization-code exchange at a fixed or server-allowlisted multi-DC token endpoint,
 * then the catalog preset on `oauth2`, probed and activated like any REST source. Provider callback
 * and token-response values are server context and never become customer-controlled preset inputs.
 */
async function completeGeneric(
  repo: Awaited<ReturnType<OAuthRouteDeps['runtime']['store']['forWorkspace']>>,
  deps: OAuthRouteDeps,
  provider: OAuthProviderId,
  client: OAuthClientConfig,
  code: string,
  state: OAuthState,
  callbackBody: Readonly<Record<string, unknown>>,
  actorId: string,
  pkceVerifier?: string,
): Promise<ActivatedSourceDto> {
  const preset = oauthPreset(provider)
  if (!preset) throw exchangeFailed()
  let callbackValues: Record<string, string>
  try {
    callbackValues = oauthCallbackValues(preset.oauth, callbackBody)
  } catch {
    throw invalidState()
  }
  const resolved = oauthProviderSpec(provider).resolveAccount?.(state.vals ?? {})
  if (oauthProviderSpec(provider).resolveAccount && !resolved) throw invalidState()
  const exchange = await exchangeGenericTokens(
    deps,
    resolved ? { ...client, tokenUrl: resolved.tokenUrl } : client,
    code,
    preset.oauth,
    { ...(state.vals ?? {}), ...callbackValues },
    state.scope,
    pkceVerifier,
  )
  const credentials = {
    ...oauthCredentials(exchange.tokens),
    ...(preset.oauth?.tokenEndpoint || resolved
      ? { [OAUTH_FIELDS.tokenUrl]: exchange.tokenUrl }
      : {}),
  }
  const context = { ...callbackValues, ...exchange.values }
  return state.c !== undefined
    ? reconnectGenericPreset(
        repo,
        deps,
        provider,
        state.c,
        credentials,
        state.vals ?? {},
        actorId,
        context,
        exchange.grantedScopes,
      )
    : activateGenericPreset(repo, deps, provider, credentials, state.vals ?? {}, actorId, context, {
        grantedScopes: exchange.grantedScopes,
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
  provider: 'amocrm' | 'kommo',
  client: OAuthClientConfig,
  code: string,
  referer: string | undefined,
  actorId: string,
): Promise<ActivatedSourceDto> {
  // SSRF guard: the code is exchanged only at `{subdomain}.{fixed amoCRM zone}`, and only at
  // a zone of the application that issued it (a Kommo code never goes to amoCRM, or back).
  const account = parseAmoReferer(referer)
  if (!account.ok || isKommoZone(account.zone) !== (provider === 'kommo'))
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
    { ...deps, amoOAuth: client },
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
  let grantedScopes: string[]
  try {
    const response = await (deps.restTransport ?? safeGetJson)({
      url,
      headers: { accept: 'application/json' },
      policy: deps.restEgress,
      timeoutMs: 15_000,
    })
    if (response.status !== 200) throw exchangeFailed()
    // In Bitrix24's official token response, domain is the OAuth SERVER, not
    // the customer's portal. Proof is the exact HTTPS client_endpoint plus
    // member_id/scopes from the OAuth server; the browser's domain is only a
    // signed-state consistency check and cannot attest token ownership.
    const identity = verifyBitrixOAuthTenant(response.body, portal)
    grantedScopes = [...identity.scopes]
    tokens = tokensFromResponse(response.body, deps.now())
  } catch {
    // Fail closed with a stable public error; never log a token or vendor body.
    throw exchangeFailed()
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
    grantedScopes,
  })
}
