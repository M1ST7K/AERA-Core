import { googleAnalyticsTrafficMap, googleAnalyticsTrafficResource } from '@aera/connector-presets'
import { CONNECTOR_OAUTH_APPLICATIONS } from '@aera/connector-presets/oauth-applications'
import { aeraTrackingConnector } from '@aera/connector-aera-tracking'
import {
  TBANK_TACQ_KEY,
  createTBankTacqConnector,
  parseTBankTacqConfig,
} from '@aera/connector-tbank-tacq'
import { TBANK_EACQ_KEY, createTBankEacqConnector, parseMerchantConfig } from './tbank-eacq'
import {
  AMOCRM_CONNECTOR_KEY,
  amoOAuthClientId,
  createAmoConnectorFromConfig,
  type AmoTransport,
} from '@aera/connector-amocrm'
import {
  GENERIC_ENTITY_TYPES,
  GENERIC_WEBHOOK_KEY,
  createGenericWebhookConnector,
} from '@aera/connector-generic-webhook'
import {
  CLINIKO_CONNECTOR_KEY,
  createClinikoConnectorFromConfig,
  createDental4WebConnectorFromConfig,
  createDrChronoConnectorFromConfig,
  createFhirR4ConnectorFromConfig,
  createHealthieConnectorFromConfig,
  createOpenDentalConnectorFromConfig,
  createRestConnector,
  createSembleConnectorFromConfig,
  DEFAULT_EGRESS_POLICY,
  DENTAL4WEB_CONNECTOR_KEY,
  DRCHRONO_CONNECTOR_KEY,
  FHIR_R4_CONNECTOR_KEY,
  HEALTHIE_CONNECTOR_KEY,
  OPENDENTAL_CONNECTOR_KEY,
  parseRestConfig,
  REST_CONNECTOR_KEY,
  SEMBLE_CONNECTOR_KEY,
  type Dental4WebTransport,
  type DrChronoTransport,
  type EgressPolicy,
  type HealthieTransport,
  type OpenDentalTransport,
  type RestTransport,
  type RestConfig,
  type SembleTransport,
} from '@aera/connector-rest'
import {
  ConnectorError,
  type ConnectorDefinition,
  type OAuthClientConfig,
  type OAuthClients,
} from '@aera/connector-sdk'
import { CAPABILITY_FOR_TYPE, type Connection } from '@aera/domain'

export type ConnectorFactory = (connection: Connection) => ConnectorDefinition

/**
 * Restart-safe provider registry.
 *
 * Connections persist providerKey/providerVersion in the database. After a process restart the
 * runtime asks this registry to rebuild the connector implementation for the stored connection,
 * so integrations do not depend on an in-memory bindConnector() call.
 */
export class ConnectorRegistry {
  private readonly factories = new Map<string, ConnectorFactory>()

  register(providerKey: string, factory: ConnectorFactory): this {
    if (this.factories.has(providerKey))
      throw new Error(`Connector provider already registered: ${providerKey}`)
    this.factories.set(providerKey, factory)
    return this
  }

  registerDefinition(definition: ConnectorDefinition): this {
    return this.register(definition.key, () => definition)
  }

  resolve = (connection: Connection): ConnectorDefinition | undefined => {
    const factory = this.factories.get(connection.providerKey)
    if (!factory) return undefined
    const connector = factory(connection)
    if (connector.key !== connection.providerKey)
      throw new Error(
        `Connector registry mismatch: expected ${connection.providerKey}, got ${connector.key}`,
      )
    return connector
  }

  has(providerKey: string): boolean {
    return this.factories.has(providerKey)
  }

  keys(): string[] {
    return [...this.factories.keys()].sort()
  }
}

export type BuiltinRegistryOptions = {
  /** Outbound policy for user-configured REST endpoints; defaults to public HTTPS only. */
  restEgress?: EgressPolicy
  /** Test seam for the amoCRM API; production uses HTTPS to the account's fixed host. */
  amoTransport?: AmoTransport
  /** Test seam for REST providers; production uses the hardened HTTP client. */
  restTransport?: RestTransport
  /** Test seam for Cliniko; production uses the hardened HTTP client and fixed shard host. */
  clinikoTransport?: RestTransport
  /** Test seam for generic FHIR R4 servers; production uses the hardened HTTP client. */
  fhirTransport?: RestTransport
  /** Test seam for the fixed-host Dental4Web API. */
  dental4webTransport?: Dental4WebTransport
  /** Test seam for the fixed-host Open Dental Remote API. */
  openDentalTransport?: OpenDentalTransport
  /** Test seam for the fixed-host Semble GraphQL API. */
  sembleTransport?: SembleTransport
  /** Test seam for the fixed-host Healthie GraphQL API. */
  healthieTransport?: HealthieTransport
  /** Test seam for the fixed-host DrChrono REST API. */
  drchronoTransport?: DrChronoTransport
  /** OAuth applications from server configuration ({@link oauthClientsFromEnv}). */
  oauthClients?: OAuthClients
}

/**
 * Compatibility for Metrica connections issued before the preset capped date1.
 * AERA test/workspaces may retain 1,000,000 days of history; sending a pre-Metrica
 * year to the provider made every incremental sync fail with HTTP 400.
 * This is a read-time shape correction, not a credential change or a DB rewrite.
 * Only the exact official Metrica template/endpoint and known purchase resource qualify.
 */
export function capLegacyMetricaLookback(config: RestConfig): RestConfig {
  if (
    config.template !== 'yandex_metrica' ||
    config.baseUrl !== 'https://api-metrika.yandex.net/stat/v1'
  )
    return config
  let changed = false
  const resources = config.resources.map((resource) => {
    if (
      resource.key !== 'purchases' ||
      resource.path !== '/data' ||
      resource.entityType !== 'order'
    )
      return resource
    if (resource.maxLookbackDays && resource.maxLookbackDays <= 365) return resource
    changed = true
    return { ...resource, maxLookbackDays: 365 }
  })
  // Existing OAuth connections persist a purchases-only config. Append a read-only
  // traffic report at runtime, preserving prior resource-index cursors and all secrets.
  // Only the known official purchase report from this Metrica preset qualifies.
  const purchases = resources.find(
    (resource) =>
      resource.key === 'purchases' &&
      resource.path === '/data' &&
      resource.entityType === 'order' &&
      resource.query['metrics'] === 'ym:s:ecommerceRevenue' &&
      resource.query['dimensions'] === 'ym:s:purchaseID,ym:s:date',
  )
  const counter = purchases?.query['ids']
  if (
    purchases &&
    counter &&
    /^\d{1,20}$/.test(counter) &&
    !resources.some((resource) => resource.key === 'traffic_by_source') &&
    resources.length < 10
  ) {
    // A legacy purchase timestamp field must not be carried into daily traffic.
    const { updatedAtPath: _legacyPurchaseTimestamp, ...trafficBase } = purchases
    resources.push({
      ...trafficBase,
      key: 'traffic_by_source',
      entityType: 'marketing_performance',
      query: {
        ids: counter,
        metrics: 'ym:s:visits,ym:s:users,ym:s:pageviews',
        dimensions: 'ym:s:date,ym:s:lastTrafficSource',
        date2: 'today',
        accuracy: 'full',
      },
      idPath: 'dimensions[0].name',
      idSuffixPaths: ['dimensions[1].id'],
      createdAtPath: 'dimensions[0].name',
      maxLookbackDays: 365,
    })
    changed = true
  }
  return changed ? { ...config, resources } : config
}

/**
 * Old persisted GA4 sources can contain only the ecommerce purchase report while the
 * current canonical preset also exposes sessions. Append precisely one official GA4
 * read-only resource at runtime. Keep purchases at index zero (durable cursor identity),
 * the stored OAuth grant and the original mapping untouched.
 */
export function appendLegacyGa4Traffic(config: RestConfig): RestConfig {
  if (
    config.template !== 'google-analytics' ||
    config.baseUrl !== 'https://analyticsdata.googleapis.com/v1beta' ||
    config.auth.kind !== 'oauth2' ||
    config.auth.client !== 'google-analytics' ||
    config.resources.length !== 1
  )
    return config
  const purchases = config.resources[0]!
  const property = /^\/properties\/([1-9]\d{0,19}):runReport$/.exec(purchases.path)
  if (
    purchases.key !== 'purchases' ||
    purchases.entityType !== 'order' ||
    purchases.method !== 'POST' ||
    purchases.responseRoot !== 'rows' ||
    !property ||
    purchases.idPath !== 'dimensionValues[0].value'
  )
    return config
  // A matching key/path alone does not authorize adding a second report to a
  // customized resource. Verify the real historical ecommerce report signature.
  const body =
    purchases.body && !Array.isArray(purchases.body) && typeof purchases.body === 'object'
      ? (purchases.body as Record<string, unknown>)
      : null
  const dimensions = body?.['dimensions']
  const metrics = body?.['metrics']
  const dimensionNames = Array.isArray(dimensions)
    ? dimensions.map((item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? (item as Record<string, unknown>)['name']
          : null,
      )
    : []
  const metricNames = Array.isArray(metrics)
    ? metrics.map((item: unknown) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? (item as Record<string, unknown>)['name']
          : null,
      )
    : []
  if (
    dimensionNames.length !== 2 ||
    dimensionNames[0] !== 'transactionId' ||
    dimensionNames[1] !== 'date' ||
    metricNames.length !== 1 ||
    metricNames[0] !== 'purchaseRevenue'
  )
    return config
  const currencyCode = body?.['currencyCode']
  const currency =
    typeof currencyCode === 'string' && /^[A-Z]{3}$/.test(currencyCode) ? currencyCode : undefined
  const augmented = parseRestConfig({
    ...config,
    resources: [
      ...config.resources,
      googleAnalyticsTrafficResource({
        propertyId: property[1]!,
        ...(currency ? { currency } : {}),
      }),
    ],
  })
  return augmented.ok ? augmented.value : config
}

/** Only the official daily visits report may use a server-owned fallback map.
 * A custom report on the same host must supply an explicit validated user mapping. */
export function verifiedMetricaTrafficCounter(config: RestConfig): string | null {
  if (
    config.template !== 'yandex_metrica' ||
    config.baseUrl !== 'https://api-metrika.yandex.net/stat/v1'
  )
    return null
  const resource = config.resources.find((r) => r.key === 'traffic_by_source')
  if (
    !resource ||
    resource.entityType !== 'marketing_performance' ||
    resource.path !== '/data' ||
    resource.query['metrics'] !== 'ym:s:visits,ym:s:users,ym:s:pageviews' ||
    resource.query['dimensions'] !== 'ym:s:date,ym:s:lastTrafficSource' ||
    resource.idPath !== 'dimensions[0].name' ||
    resource.createdAtPath !== 'dimensions[0].name' ||
    resource.idSuffixPaths?.length !== 1 ||
    resource.idSuffixPaths[0] !== 'dimensions[1].id'
  )
    return null
  const counter = resource.query['ids']
  return counter && /^\d{1,20}$/.test(counter) ? counter : null
}

export function createBuiltinConnectorRegistry(
  options: BuiltinRegistryOptions = {},
): ConnectorRegistry {
  const registry = new ConnectorRegistry().registerDefinition(aeraTrackingConnector)
  registry.register(REST_CONNECTOR_KEY, (connection) => {
    const parsed = parseRestConfig(connection.config ?? {})
    if (!parsed.ok)
      throw new ConnectorError('VALIDATION_FAILED', 'Stored REST configuration is invalid')
    const metricaCompatible = capLegacyMetricaLookback(parsed.value)
    const metricaCounter = verifiedMetricaTrafficCounter(metricaCompatible)
    const compatible = appendLegacyGa4Traffic(metricaCompatible)
    const recoveredGa4 = compatible !== metricaCompatible
    const purchaseBody = recoveredGa4 ? metricaCompatible.resources[0]?.body : undefined
    const currencyCode =
      purchaseBody && !Array.isArray(purchaseBody) && typeof purchaseBody === 'object'
        ? (purchaseBody as Record<string, unknown>)['currencyCode']
        : undefined
    const currency =
      typeof currencyCode === 'string' && /^[A-Z]{3}$/.test(currencyCode) ? currencyCode : undefined
    return createRestConnector({
      config: compatible,
      capabilities: connection.capabilities,
      // A validated official visits report can recover a historical missing map.
      // Never interpret a customized report with hard-coded metric positions.
      ...(metricaCounter
        ? {
            defaultFieldMaps: {
              traffic_by_source: {
                sessions: { path: 'metrics[0]' },
                activeUsers: { path: 'metrics[1]' },
                views: { path: 'metrics[2]' },
                adAccountId: { fixed: metricaCounter },
                utm: { source: { path: 'dimensions[1].id' } },
              },
            },
          }
        : {}),
      // Fixed-origin Metrica and GA4 are disjoint templates; neither fallback
      // overrides an explicit saved connection mapping.
      ...(recoveredGa4
        ? {
            defaultFieldMaps: {
              traffic: googleAnalyticsTrafficMap({ ...(currency ? { currency } : {}) }),
            },
          }
        : {}),
      policy: options.restEgress ?? DEFAULT_EGRESS_POLICY,
      ...(options.restTransport ? { transport: options.restTransport } : {}),
      ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
    })
  })
  registry.register(CLINIKO_CONNECTOR_KEY, (connection) =>
    createClinikoConnectorFromConfig(
      connection.config ?? {},
      options.clinikoTransport,
      options.restEgress ?? DEFAULT_EGRESS_POLICY,
    ),
  )
  registry.register(FHIR_R4_CONNECTOR_KEY, (connection) =>
    createFhirR4ConnectorFromConfig(
      connection.config ?? {},
      options.fhirTransport,
      options.restEgress ?? DEFAULT_EGRESS_POLICY,
    ),
  )
  registry.register(DENTAL4WEB_CONNECTOR_KEY, (connection) =>
    createDental4WebConnectorFromConfig(
      connection.config ?? {},
      options.dental4webTransport,
      options.restEgress ?? DEFAULT_EGRESS_POLICY,
    ),
  )
  registry.register(OPENDENTAL_CONNECTOR_KEY, (connection) =>
    createOpenDentalConnectorFromConfig(
      connection.config ?? {},
      options.openDentalTransport,
      options.restEgress ?? DEFAULT_EGRESS_POLICY,
    ),
  )
  registry.register(SEMBLE_CONNECTOR_KEY, (connection) =>
    createSembleConnectorFromConfig(
      connection.config ?? {},
      options.sembleTransport,
      options.restEgress ?? DEFAULT_EGRESS_POLICY,
    ),
  )
  registry.register(HEALTHIE_CONNECTOR_KEY, (connection) =>
    createHealthieConnectorFromConfig(
      connection.config ?? {},
      options.healthieTransport,
      options.restEgress ?? DEFAULT_EGRESS_POLICY,
    ),
  )
  registry.register(DRCHRONO_CONNECTOR_KEY, (connection) =>
    createDrChronoConnectorFromConfig(
      connection.config ?? {},
      options.drchronoTransport,
      options.restEgress ?? DEFAULT_EGRESS_POLICY,
      options.oauthClients?.drchrono,
    ),
  )
  registry.register(AMOCRM_CONNECTOR_KEY, (connection) =>
    createAmoConnectorFromConfig(
      connection.config ?? {},
      options.amoTransport,
      options.oauthClients?.[amoOAuthClientId(connection.config ?? {})],
    ),
  )
  registry.register(TBANK_TACQ_KEY, (connection) => {
    // Closing the flag must stop EXISTING saved sources too, not just the
    // owner credential-intake route. No T-API read can occur after a rollback.
    if (process.env.AERA_TBANK_TACQ_READ_ENABLED !== 'true')
      throw new ConnectorError('AUTH_INVALID', 'T-Bank trade acquiring is disabled')
    return createTBankTacqConnector(parseTBankTacqConfig(connection.config ?? {}))
  })
  registry.register(TBANK_EACQ_KEY, (connection) =>
    createTBankEacqConnector(parseMerchantConfig(connection.config ?? {})),
  )
  registry.register(GENERIC_WEBHOOK_KEY, (connection) =>
    createGenericWebhookConnector({
      entityTypes: GENERIC_ENTITY_TYPES.filter(
        (type) => connection.capabilities[CAPABILITY_FOR_TYPE[type]],
      ),
      verification: connection.config?.['verification'] === 'token' ? 'token' : 'hmac',
      ...(connection.config?.['template'] === 'tilda' ? { payloadFormat: 'tilda' as const } : {}),
      adSpend: connection.capabilities.adSpend === true,
    }),
  )
  return registry
}

/**
 * One OAuth application AERA is registered as (ADR-017, ADR-018). The id equals the catalog
 * preset id of the system (`^[a-z0-9][a-z0-9-]{0,47}$`); the website matches buttons by it.
 * Token and consent endpoints are fixed here, never taken from a request or a stored config.
 */
export type OAuthProviderSpec = {
  /** Environment prefix: `<PREFIX>_CLIENT_ID`, `_CLIENT_SECRET`, `_REDIRECT_URI`. */
  prefix: string
  /** Default fixed token endpoint (code exchange and refresh). */
  tokenUrl?: string
  /** Additional exact server-approved token endpoints for multi-DC providers. */
  tokenUrls?: readonly string[]
  tokenRequest?: 'query' | 'json' | 'form'
  /**
   * How the client authenticates at the token endpoint: `client_id`/`client_secret` in the body
   * (default) or an HTTP Basic header (RFC 6749 §2.3.1), which some providers require.
   */
  clientAuth?: 'body' | 'basic'
  /**
   * Server-owned account resolver for OAuth systems where the token and consent endpoints
   * are on the customer's verified account host (never accept arbitrary callback URLs).
   */
  resolveAccount?: (
    values: Readonly<Record<string, string>>,
  ) => { values: Record<string, string>; authorizeUrl: string; tokenUrl: string } | null
  /** Provider-owned authentication proof for a signed callback. */
  verifyCallback?: (input: {
    code: string
    state: string
    params: Readonly<Record<string, string>>
    values: Readonly<Record<string, string>>
    clientSecret: string
    now: Date
  }) => boolean
  /** Exact vendor endpoint rule for per-account refreshes (server declaration only). */
  allowTokenUrl?: (url: string) => boolean
  /** Consent page for the generic flow; amoCRM and Bitrix24 build their own. */
  authorizeUrl?: string
  scope?: string
  authorizeParams?: Readonly<Record<string, string>>
  /** Authorization Code flow uses an S256 challenge and a server-only verifier. */
  pkce?: boolean
  /** The customer names their account host (Bitrix24 portal) before consent. */
  needsPortal: boolean
  /**
   * Further server variables sent as a header on every API request of the client:
   * `<PREFIX>_<suffix>` → header name. Required when the client is configured.
   */
  headers?: Readonly<Record<string, string>>
}

const OAUTH_PROVIDERS = {
  // Token endpoint is per account host; the connector derives it from the account address.
  amocrm: { prefix: 'AMOCRM', needsPortal: false },
  // Kommo accounts (kommo.com) use the same flow with Kommo's own integration and consent page.
  kommo: { prefix: 'KOMMO', needsPortal: false },
  // Bitrix24 issues and refreshes every portal's tokens on one authorization server
  // (apidocs.bitrix24.ru/settings/oauth: GET with the parameters in the query string).
  bitrix24: {
    prefix: 'BITRIX24',
    tokenUrl: 'https://oauth.bitrix24.tech/oauth/token/',
    tokenRequest: 'query',
    needsPortal: true,
  },
  // DrChrono OAuth2. Current support docs use form-encoded client_id/client_secret for refresh.
  drchrono: {
    prefix: 'DRCHRONO',
    authorizeUrl: 'https://app.drchrono.com/o/authorize/',
    tokenUrl: 'https://app.drchrono.com/o/token/',
    tokenRequest: 'form',
    clientAuth: 'body',
    scope: 'user:read calendar:read clinical:read settings:read',
    needsPortal: false,
  },
  // Yandex ID (yandex.ru/dev/id/doc/ru/codes/code-url): form POST to /token; refresh_token grant.
  'yandex-direct': {
    prefix: 'YANDEX_DIRECT',
    authorizeUrl: 'https://oauth.yandex.ru/authorize',
    tokenUrl: 'https://oauth.yandex.ru/token',
    tokenRequest: 'form',
    needsPortal: false,
  },
  // VK Ads Authorization Code Grant (ads.vk.ru/en/doc/api/info/Authorization), scope read_ads.
  'vk-ads': {
    prefix: 'VK_ADS',
    authorizeUrl: 'https://ads.vk.com/hq/settings/access?action=oauth2',
    tokenUrl: 'https://ads.vk.com/api/v2/oauth2/token.json',
    tokenRequest: 'form',
    scope: 'read_ads',
    needsPortal: false,
  },
  // Google OAuth 2.0 for web servers (developers.google.com/identity/protocols/oauth2/web-server);
  // offline access returns a refresh token, which Google does not rotate on refresh.
  'google-ads': {
    prefix: 'GOOGLE_ADS',
    pkce: true,
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    tokenRequest: 'form',
    scope: 'https://www.googleapis.com/auth/adwords',
    authorizeParams: { access_type: 'offline', prompt: 'consent' },
    needsPortal: false,
    // Every Google Ads API call carries the developer token (developers.google.com/google-ads/api/rest/auth).
    headers: { DEVELOPER_TOKEN: 'developer-token' },
  },
  'google-analytics': {
    prefix: 'GOOGLE_ANALYTICS',
    pkce: true,
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    tokenRequest: 'form',
    scope: 'https://www.googleapis.com/auth/analytics.readonly',
    authorizeParams: { access_type: 'offline', prompt: 'consent' },
    needsPortal: false,
  },
  // Yandex ID, same as Direct; Metrica reads statistics with metrika:read and expects
  // `Authorization: OAuth <token>` (yandex.ru/dev/metrika/ru/intro/authorization).
  yandex_metrica: {
    prefix: 'YANDEX_METRICA',
    authorizeUrl: 'https://oauth.yandex.ru/authorize',
    tokenUrl: 'https://oauth.yandex.ru/token',
    tokenRequest: 'form',
    scope: 'metrika:read',
    needsPortal: false,
  },
  // New HubSpot Projects-based apps/listings must use versioned OAuth token endpoints;
  // v1 is deprecated (2026-03 token release; v1 sunsets 2027-02-16).
  // AERA does not mark HubSpot production ready until the provider app is approved.
  hubspot: {
    prefix: 'HUBSPOT',
    authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
    tokenUrl: 'https://api.hubapi.com/oauth/2026-03/token',
    tokenRequest: 'form',
    scope: 'crm.objects.deals.read crm.objects.contacts.read',
    needsPortal: false,
  },
  // Pipedrive Marketplace app (pipedrive.readme.io/docs/marketplace-oauth-authorization): scopes
  // are set on the app; the token endpoint prefers HTTP Basic client authentication.
  pipedrive: {
    prefix: 'PIPEDRIVE',
    authorizeUrl: 'https://oauth.pipedrive.com/oauth/authorize',
    tokenUrl: 'https://oauth.pipedrive.com/oauth/token',
    tokenRequest: 'form',
    clientAuth: 'basic',
    needsPortal: false,
  },
  // Zendesk Sell (developer.zendesk.com/api-reference/sales-crm/authentication): read scope,
  // HTTP Basic client authentication at the token endpoint.
  zendesk_sell: {
    prefix: 'ZENDESK_SELL',
    authorizeUrl: 'https://api.getbase.com/oauth2/authorize',
    tokenUrl: 'https://api.getbase.com/oauth2/token',
    tokenRequest: 'form',
    clientAuth: 'basic',
    scope: 'read',
    needsPortal: false,
  },
  // Keap (developer.infusionsoft.com/getting-started-oauth-keys): scope `full`, rotating refresh.
  keap: {
    prefix: 'KEAP',
    authorizeUrl: 'https://accounts.infusionsoft.com/app/oauth/authorize',
    tokenUrl: 'https://api.infusionsoft.com/token',
    tokenRequest: 'form',
    scope: 'full',
    needsPortal: false,
  },
  // Ecwid app (docs.ecwid.com, "Native and external apps"): form POST to
  // /api/oauth/token/{store_id} (the preset appends the store); the token does not expire.
  ecwid: {
    prefix: 'ECWID',
    authorizeUrl: 'https://my.ecwid.com/api/oauth/authorize',
    tokenUrl: 'https://my.ecwid.com/api/oauth/token',
    tokenRequest: 'form',
    scope: 'read_store_profile read_orders read_customers',
    needsPortal: false,
  },
  // Provider-specific registration lives in its connector catalog; do not duplicate it here.
  ...CONNECTOR_OAUTH_APPLICATIONS,
  // Meta (Facebook Login, manual flow): GET code exchange at the Graph API; the preset then
  // trades the short-lived token for a ~60-day one (fb_exchange_token). No refresh token.
  'meta-ads': {
    prefix: 'META_ADS',
    authorizeUrl: 'https://www.facebook.com/v25.0/dialog/oauth',
    tokenUrl: 'https://graph.facebook.com/v25.0/oauth/access_token',
    tokenRequest: 'query',
    scope: 'ads_read',
    needsPortal: false,
  },
} as const satisfies Record<string, OAuthProviderSpec>

export type OAuthProviderId = keyof typeof OAUTH_PROVIDERS
export const OAUTH_PROVIDER_IDS = Object.keys(OAUTH_PROVIDERS) as OAuthProviderId[]

export function oauthProviderSpec(id: OAuthProviderId): OAuthProviderSpec {
  return OAUTH_PROVIDERS[id]
}

const CLIENT_VALUE = /^[\x21-\x7e]{1,512}$/

function redirectUriError(value: string, production: boolean): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'must be an absolute URL'
  }
  if (url.username || url.password || url.hash || url.toString() !== value)
    return 'must be an exact URL without credentials or fragment'
  if (url.protocol === 'https:') return null
  if (!production && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    return null
  return 'must be an HTTPS URL'
}

export function oauthClientsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: { production: boolean },
): Partial<Record<OAuthProviderId, OAuthClientConfig>> {
  const clients: Partial<Record<OAuthProviderId, OAuthClientConfig>> = {}
  for (const id of OAUTH_PROVIDER_IDS) {
    const provider: OAuthProviderSpec = OAUTH_PROVIDERS[id]
    const names = ['CLIENT_ID', 'CLIENT_SECRET', 'REDIRECT_URI'].map(
      (n) => `${provider.prefix}_${n}`,
    )
    const [clientId, clientSecret, redirectUri] = names.map((n) => env[n]?.trim() || undefined)
    const present = [clientId, clientSecret, redirectUri].filter(Boolean).length
    if (present === 0) continue
    if (present < 3) throw new Error(`${names.join(', ')} must be set together`)
    if (!CLIENT_VALUE.test(clientId!) || !CLIENT_VALUE.test(clientSecret!))
      throw new Error(`${names[0]} and ${names[1]} must be printable ASCII without spaces`)
    const uriError = redirectUriError(redirectUri!, options.production)
    if (uriError) throw new Error(`${names[2]} ${uriError}`)
    const headers: Record<string, string> = {}
    for (const [suffix, header] of Object.entries(provider.headers ?? {})) {
      const name = `${provider.prefix}_${suffix}`
      const value = env[name]?.trim()
      if (!value) throw new Error(`${name} must be set with ${names[0]}`)
      if (!CLIENT_VALUE.test(value))
        throw new Error(`${name} must be printable ASCII without spaces`)
      headers[header] = value
    }
    clients[id] = {
      clientId: clientId!,
      clientSecret: clientSecret!,
      redirectUri: redirectUri!,
      ...(provider.tokenUrl ? { tokenUrl: provider.tokenUrl } : {}),
      ...(provider.tokenUrls?.length ? { tokenUrls: provider.tokenUrls } : {}),
      ...(provider.tokenRequest ? { tokenRequest: provider.tokenRequest } : {}),
      ...(provider.allowTokenUrl ? { allowTokenUrl: provider.allowTokenUrl } : {}),
      ...('clientAuth' in provider && provider.clientAuth
        ? { clientAuth: provider.clientAuth }
        : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    }
  }
  return clients
}
