import {
  authHeaders,
  parseRestConfig,
  REST_CONNECTOR_KEY,
  safeGetJson,
  type EgressPolicy,
  type RestConfig,
  type RestTransport,
} from '@aera/connector-rest'
import type { Connection } from '@aera/domain'

/**
 * Non-secret account/dataset scope from a validated catalog REST configuration.
 * The common API domain and a user's display name must NEVER identify an account.
 * Identifiers selected in official provider APIs are scoped to that exact dataset.
 * Absence is deliberate: shared-host accounts need a separate authenticated probe.
 */
export function catalogDatasetIdentity(config: RestConfig): string | undefined {
  const template = config.template
  if (!template) return undefined
  const first = config.resources[0]
  if (!first) return undefined
  let origin: URL
  try {
    origin = new URL(config.baseUrl)
    if (origin.protocol !== 'https:' || origin.username || origin.password) return undefined
  } catch {
    return undefined
  }
  const host = origin.hostname.toLowerCase()
  const fixedHosts: Record<string, string> = {
    airtable: 'api.airtable.com',
    'google-analytics': 'analyticsdata.googleapis.com',
    'google-ads': 'googleads.googleapis.com',
    'meta-ads': 'graph.facebook.com',
    bigcommerce: 'api.bigcommerce.com',
    ecwid: 'app.ecwid.com',
    yclients: 'api.yclients.com',
    yandex_metrica: 'api-metrika.yandex.net',
    yandex_market: 'api.partner.market.yandex.ru',
  }
  if (fixedHosts[template] && fixedHosts[template] !== host) return undefined
  const path = first.path
  const capture = (pattern: RegExp, input = path) => input.match(pattern)?.[1]
  const segment = (text: unknown) =>
    typeof text === 'string' &&
    text.length > 0 &&
    text.length <= 180 &&
    /^[a-zA-Z0-9_.:@/-]+$/.test(text)
      ? text // provider IDs and Airtable base/table IDs can be case-sensitive
      : undefined
  const id = (value: unknown) => {
    const safe = segment(value)
    return safe ? `catalog:${template}:${safe}` : undefined
  }
  const originWithPath = () => id(host + origin.pathname.replace(/\/+$/, ''))
  const fromHost = (domain: RegExp) => (domain.test(host) ? id(host) : undefined)
  const fromPath = (regex: RegExp) => id(capture(regex))
  const data =
    first.body && typeof first.body === 'object' && !Array.isArray(first.body)
      ? (first.body as Record<string, unknown>)
      : {}
  const v =
    data['variables'] && typeof data['variables'] === 'object'
      ? (data['variables'] as Record<string, unknown>)
      : {}
  const query = first.query as Readonly<Record<string, string>>
  const header = (name: string) =>
    Object.entries(config.staticHeaders).find(([key]) => key.toLowerCase() === name)?.[1]

  switch (template) {
    case 'airtable':
      return id(capture(/^\/(app[A-Za-z0-9]+\/tbl[A-Za-z0-9]+)$/))
    case 'google-analytics':
      return fromPath(/^\/properties\/([1-9]\d*):runReport$/)
    case 'google-ads':
      return fromPath(/^\/customers\/(\d{10})\/googleAds:search$/)
    case 'meta-ads':
      return fromPath(/^\/act_(\d+)\/insights$/)
    case 'shopify':
      return fromHost(/^[a-z0-9-]+\.myshopify\.com$/)
    case 'pipedrive':
      return fromHost(/^[a-z0-9-]+\.pipedrive\.com$/)
    case 'bitrix24':
      return fromHost(/^[a-z0-9-]+\.bitrix24\.(ru|com|by|kz)$/)
    case 'kommo':
      return fromHost(/^[a-z0-9-]+\.kommo\.com$/)
    case 'freshsales':
      return fromHost(/^[a-z0-9-]+\.myfreshworks\.com$/)
    case 'retailcrm':
      return fromHost(/^[a-z0-9-]+\.retailcrm\.ru$/)
    case 'planfix':
      return fromHost(/^[a-z0-9-]+\.planfix\.ru$/)
    case 'insales':
      return fromHost(/^[a-z0-9-]+\.myinsales\.ru$/)
    case 'activecampaign':
      return fromHost(/^[a-z0-9-]+\.api-[a-z0-9]+\.com$/)
    case 'woocommerce':
    case 'onec_odata':
      return originWithPath()
    case 'odoo': {
      // Odoo JSON-RPC execute_kw uses args[0] for the database. Multiple DBs can
      // share one server; never key just on the hostname, user ID or API key.
      const params = data['params']
      const args =
        params && typeof params === 'object' && !Array.isArray(params)
          ? (params as Record<string, unknown>)['args']
          : undefined
      const database = Array.isArray(args) ? args[0] : undefined
      return typeof database === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(database)
        ? id(host + origin.pathname.replace(/\/+$/, '') + ':' + database)
        : undefined
    }
    case 'bigcommerce':
      return id(capture(/^\/stores\/([a-z0-9]+)(?:\/|$)/i, origin.pathname))
    case 'ecwid':
      return id(capture(/^\/api\/v3\/(\d+)(?:\/|$)/, origin.pathname))
    case 'yclients':
      return fromPath(/^\/records\/(\d+)$/)
    case 'mailchimp': {
      const list = capture(/^\/lists\/([a-z0-9]+)\/members$/i)
      return list && /^[a-z0-9]+\.api\.mailchimp\.com$/.test(host)
        ? id(host + ':' + list)
        : undefined
    }
    case 'monday_crm':
      return id(
        Array.isArray(v['board']) && v['board'].length === 1 ? String(v['board'][0]) : undefined,
      )
    case 'ozon':
      return id(header('client-id'))
    case 'tbank':
      return id(query['accountNumber'])
    case 'iiko':
      return id(
        Array.isArray(data['organizationIds']) && data['organizationIds'].length === 1
          ? data['organizationIds'][0]
          : undefined,
      )
    case 'roistat':
      return id(query['project'])
    case 'calltouch':
      return fromPath(/^\/(\d+)\/calls-diary\/calls$/)
    case 'yandex_metrica':
      return id(query['ids'])
    case 'yandex_market':
      return fromPath(/^\/v1\/businesses\/(\d+)\/orders$/)
    // The login is a representative, not the advertiser ID; authenticate Clients.get.
    case 'yandex-direct':
      return undefined
    case 'calendly':
      return id(
        capture(
          /^https:\/\/api\.calendly\.com\/organizations\/([a-z0-9-]+)$/i,
          query['organization'] ?? '',
        ),
      )
    default:
      return undefined
  }
}

/**
 * A source may contain more than one provider dataset. Keep each authenticated
 * catalog scope stable, while allowing regular query filters and form settings
 * to evolve without forcing a reconnect. First-resource-only checks are unsafe.
 */
export function sameCatalogDatasetScopes(before: RestConfig, after: RestConfig): boolean {
  if (
    before.template !== after.template ||
    before.baseUrl !== after.baseUrl ||
    before.resources.length !== after.resources.length
  )
    return false
  const byKey = new Map(before.resources.map((resource) => [resource.key, resource]))
  const scoped = Boolean(catalogDatasetIdentity(before) || catalogDatasetIdentity(after))
  for (const next of after.resources) {
    const previous = byKey.get(next.key)
    if (!previous) return false
    const oldId = catalogDatasetIdentity({ ...before, resources: [previous] })
    const newId = catalogDatasetIdentity({ ...after, resources: [next] })
    if (oldId !== newId) return false
    // For a secondary resource with no parsable account/dataset identifier,
    // fail closed on changing its endpoint rather than silently mixing data.
    if (scoped && !oldId && previous.path !== next.path) return false
  }
  return true
}

/** A failed/malformed who-am-I response must never silently make a duplicate source. */
export class AccountIdentityVerificationError extends Error {
  readonly code = 'SOURCE_IDENTITY_UNVERIFIED'
  constructor() {
    super('Provider account identity could not be verified')
  }
}

/**
 * Authenticated canonical account discovery, using the same validated REST auth and
 * hardened egress transport as connector probes. No credentials/response bodies logged
 * or persisted, and the URL is fixed per official provider.
 */
export async function verifiedRemoteAccountIdentity(
  config: RestConfig,
  credentials: Readonly<Record<string, string>>,
  policy: EgressPolicy,
  transport: RestTransport = safeGetJson,
): Promise<string | undefined> {
  const provider = config.template
  const probes: Record<string, { url: string; key: string; check: RegExp }> = {
    hubspot: {
      url: 'https://api.hubapi.com/integrations/v1/me',
      key: 'portalId',
      check: /^[1-9]\d{0,19}$/,
    },
    close: {
      url: 'https://api.close.com/api/v1/me/',
      key: 'organization_id',
      check: /^orga_[A-Za-z0-9]{12,80}$/,
    },
    copper: {
      url: 'https://api.copper.com/developer_api/v1/account',
      key: 'id',
      check: /^[1-9]\d{0,19}$/,
    },
    moysklad: {
      url: 'https://api.moysklad.ru/api/remap/1.2/context/employee',
      key: 'accountId',
      check: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    },
    stripe: {
      url: 'https://api.stripe.com/v1/account',
      key: 'id',
      check: /^acct_[A-Za-z0-9]{8,50}$/,
    },
    square: {
      url: 'https://connect.squareup.com/v2/merchants/me',
      key: 'merchant.id',
      check: /^[A-Z0-9]{8,40}$/,
    },
    wildberries: {
      url: 'https://common-api.wildberries.ru/api/v1/seller-info',
      key: 'sid',
      check: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    },
    calendly: {
      url: 'https://api.calendly.com/users/me',
      key: 'resource.current_organization',
      check: /^https:\/\/api\.calendly\.com\/organizations\/[A-Za-z0-9-]{8,80}$/,
    },
    zendesk_sell: {
      // The account ID, not the authenticating agent's user ID, is stable.
      url: 'https://api.getbase.com/v2/accounts/self',
      key: 'data.id',
      check: /^[1-9]\d{0,19}$/,
    },
  }
  // Stable account IDs used in Basic Auth are not passwords or fingerprints.
  // The upstream sample has already been validated with these credentials.
  if ((provider === 'yookassa' || provider === 'cloudpayments') && config.auth.kind === 'basic') {
    const shop = credentials['username']
    const basicOrigins: Record<string, string> = {
      yookassa: 'https://api.yookassa.ru/v3',
      cloudpayments: 'https://api.cloudpayments.ru',
    }
    if (config.baseUrl !== basicOrigins[provider] || !shop || !/^[a-zA-Z0-9_-]{4,100}$/.test(shop))
      throw new AccountIdentityVerificationError()
    return `account:${provider}:${shop}`
  }
  if (provider === 'uis') {
    // UIS Data API get.account returns the stable customer app_id. The shared
    // endpoint and permanent API token are never source identity substitutes.
    if (config.baseUrl !== 'https://dataapi.uiscom.ru' || config.auth.kind !== 'body_template')
      throw new AccountIdentityVerificationError()
    const token = credentials['token']
    if (!token) throw new AccountIdentityVerificationError()
    let response: Awaited<ReturnType<RestTransport>>
    try {
      response = await transport({
        url: new URL('https://dataapi.uiscom.ru/v2.0'),
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'aera',
          method: 'get.account',
          params: { access_token: token },
        }),
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        timeoutMs: 8_000,
        policy,
      })
    } catch {
      throw new AccountIdentityVerificationError()
    }
    const body = response.body
    const result =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)['result']
        : undefined
    const data =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>)['data']
        : undefined
    const entry = Array.isArray(data) && data.length === 1 ? data[0] : undefined
    const raw =
      entry && typeof entry === 'object' && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)['app_id']
        : undefined
    const appId =
      typeof raw === 'number' && Number.isSafeInteger(raw)
        ? String(raw)
        : typeof raw === 'string'
          ? raw
          : ''
    if (response.status !== 200 || !/^[1-9]\d{0,19}$/.test(appId))
      throw new AccountIdentityVerificationError()
    return 'account:uis:' + appId
  }

  if (provider === 'intercom') {
    // A shared API hostname and the authenticating admin do not identify a tenant.
    // Authenticate GET /me and bind the immutable workspace app.id_code + region.
    const regionalOrigins: Record<string, string> = {
      'https://api.intercom.io': 'US',
      'https://api.eu.intercom.io': 'EU',
      'https://api.au.intercom.io': 'AU',
    }
    const expected = regionalOrigins[config.baseUrl]
    if (
      !expected ||
      (config.auth.kind !== 'oauth2' && config.auth.kind !== 'bearer') ||
      (config.auth.kind === 'oauth2' && config.auth.client !== 'intercom')
    )
      throw new AccountIdentityVerificationError()
    const token = config.auth.kind === 'oauth2' ? credentials['accessToken'] : credentials['token']
    if (!token) throw new AccountIdentityVerificationError()
    let response: Awaited<ReturnType<RestTransport>>
    try {
      response = await transport({
        url: new URL('/me', config.baseUrl),
        headers: {
          accept: 'application/json',
          'Intercom-Version': '2.11',
          ...authHeaders(
            config.auth,
            credentials,
            config.auth.kind === 'oauth2' ? token : undefined,
          ),
        },
        timeoutMs: 8_000,
        policy,
      })
    } catch {
      throw new AccountIdentityVerificationError()
    }
    const body =
      response.body && typeof response.body === 'object' && !Array.isArray(response.body)
        ? (response.body as Record<string, unknown>)
        : {}
    const app =
      body['app'] && typeof body['app'] === 'object' && !Array.isArray(body['app'])
        ? (body['app'] as Record<string, unknown>)
        : {}
    const id = app['id_code']
    if (
      response.status !== 200 ||
      body['type'] !== 'admin' ||
      app['type'] !== 'app' ||
      app['region'] !== expected ||
      typeof id !== 'string' ||
      !/^[A-Za-z0-9_-]{4,128}$/.test(id)
    )
      throw new AccountIdentityVerificationError()
    return `account:intercom:${expected.toLowerCase()}:${id}`
  }

  if (provider === 'pipedrive') {
    // The hostname can change when a Pipedrive company is renamed. Never use it,
    // the OAuth user id or an access token as the durable source identity.
    // GET /api/v1/users/me returns the authenticated, company-bound company_id.
    const origin = new URL(config.baseUrl)
    const accountHost = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.pipedrive\.com$/.test(
      origin.hostname,
    )
    const apiKey =
      config.auth.kind === 'api_key_header' &&
      config.auth.headerName.toLowerCase() === 'x-api-token'
    if (
      origin.protocol !== 'https:' ||
      origin.username ||
      origin.password ||
      origin.port ||
      origin.pathname !== '/api/v2' ||
      origin.search ||
      origin.hash ||
      !accountHost ||
      (config.auth.kind !== 'oauth2' && !apiKey)
    )
      throw new AccountIdentityVerificationError()
    const token = config.auth.kind === 'oauth2' ? credentials['accessToken'] : credentials['apiKey']
    if (!token) throw new AccountIdentityVerificationError()
    let response: Awaited<ReturnType<RestTransport>>
    try {
      response = await transport({
        url: new URL('/api/v1/users/me', origin.origin),
        headers: {
          accept: 'application/json',
          ...authHeaders(
            config.auth,
            credentials,
            config.auth.kind === 'oauth2' ? token : undefined,
          ),
        },
        timeoutMs: 8_000,
        policy,
      })
    } catch {
      throw new AccountIdentityVerificationError()
    }
    const body =
      response.body && typeof response.body === 'object' && !Array.isArray(response.body)
        ? (response.body as Record<string, unknown>)
        : {}
    const data =
      body['data'] && typeof body['data'] === 'object' && !Array.isArray(body['data'])
        ? (body['data'] as Record<string, unknown>)
        : {}
    const rawId = data['company_id']
    const companyId =
      typeof rawId === 'number' && Number.isSafeInteger(rawId)
        ? String(rawId)
        : typeof rawId === 'string'
          ? rawId
          : ''
    const reportedDomain =
      typeof data['company_domain'] === 'string' ? data['company_domain'].toLowerCase() : ''
    const expectedAccount = origin.hostname.slice(0, -'.pipedrive.com'.length)
    if (
      response.status !== 200 ||
      body['success'] !== true ||
      !/^[1-9]\d{0,19}$/.test(companyId) ||
      (reportedDomain !== expectedAccount && reportedDomain !== origin.hostname)
    )
      throw new AccountIdentityVerificationError()
    return `account:pipedrive:${companyId}`
  }

  if (provider === 'yandex-direct') {
    if (
      config.baseUrl !== 'https://api.direct.yandex.com/json/v501' ||
      (config.auth.kind !== 'bearer' && config.auth.kind !== 'oauth2')
    )
      throw new AccountIdentityVerificationError()
    const token = config.auth.kind === 'oauth2' ? credentials['accessToken'] : credentials['token']
    if (!token) throw new AccountIdentityVerificationError()
    const login = Object.entries(config.staticHeaders).find(
      ([name]) => name.toLowerCase() === 'client-login',
    )?.[1]
    if (login && !/^[A-Za-z0-9._-]{1,64}$/.test(login)) throw new AccountIdentityVerificationError()
    // The canonical advertiser ClientId is shared across different representatives;
    // Client-Login scopes agency tokens to the selected advertiser.
    let response: Awaited<ReturnType<RestTransport>>
    try {
      response = await transport({
        url: new URL('https://api.direct.yandex.com/json/v501/clients'),
        method: 'POST',
        body: JSON.stringify({ method: 'get', params: { FieldNames: ['ClientId'] } }),
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...authHeaders(
            config.auth,
            credentials,
            config.auth.kind === 'oauth2' ? token : undefined,
          ),
          ...(login ? { 'Client-Login': login } : {}),
        },
        timeoutMs: 8_000,
        policy,
      })
    } catch {
      throw new AccountIdentityVerificationError()
    }
    const body = response.body
    const result =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)['result']
        : undefined
    const clients =
      result && typeof result === 'object' && !Array.isArray(result)
        ? (result as Record<string, unknown>)['Clients']
        : undefined
    const only = Array.isArray(clients) && clients.length === 1 ? clients[0] : undefined
    const raw =
      only && typeof only === 'object' && !Array.isArray(only)
        ? (only as Record<string, unknown>)['ClientId']
        : undefined
    const accountId =
      typeof raw === 'number' && Number.isSafeInteger(raw)
        ? String(raw)
        : typeof raw === 'string'
          ? raw
          : ''
    if (response.status !== 200 || !/^[1-9]\d{0,19}$/.test(accountId))
      throw new AccountIdentityVerificationError()
    return `account:yandex-direct:${accountId}`
  }
  const probe = provider ? probes[provider] : undefined
  if (!probe) return undefined
  // Verify the real compiled preset endpoint, not an arbitrary caller-supplied hostname.
  const expected: Record<string, string> = {
    hubspot: 'https://api.hubapi.com',
    close: 'https://api.close.com/api/v1',
    copper: 'https://api.copper.com/developer_api/v1',
    moysklad: 'https://api.moysklad.ru/api/remap/1.2',
    stripe: 'https://api.stripe.com/v1',
    square: 'https://connect.squareup.com/v2',
    wildberries: 'https://marketplace-api.wildberries.ru',
    calendly: 'https://api.calendly.com',
    zendesk_sell: 'https://api.getbase.com/v2',
  }
  if (!provider || config.baseUrl !== expected[provider])
    throw new AccountIdentityVerificationError()
  const token = credentials['accessToken']
  const headers = authHeaders(
    config.auth,
    credentials,
    config.auth.kind === 'oauth2' ? token : undefined,
  )
  if (config.auth.kind === 'oauth2' && !token) throw new AccountIdentityVerificationError()
  const copperApiKey =
    provider === 'copper' &&
    config.auth.kind === 'api_key_header' &&
    config.auth.headerName.toLowerCase() === 'x-pw-accesstoken'
  if (
    config.auth.kind !== 'bearer' &&
    config.auth.kind !== 'basic' &&
    config.auth.kind !== 'oauth2' &&
    !copperApiKey &&
    !(provider === 'wildberries' && config.auth.kind === 'header_template')
  )
    throw new AccountIdentityVerificationError()
  let copperHeaders: Record<string, string> = {}
  if (provider === 'copper') {
    const email = config.staticHeaders['X-PW-UserEmail']
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !copperApiKey)
      throw new AccountIdentityVerificationError()
    copperHeaders = { 'X-PW-Application': 'developer_api', 'X-PW-UserEmail': email }
  }
  let response: Awaited<ReturnType<RestTransport>>
  try {
    response = await transport({
      url: new URL(probe.url),
      // MoySklad JSON API 1.2 answers 400 (error 1062) to any Accept other than this exact value.
      headers: {
        accept: provider === 'moysklad' ? 'application/json;charset=utf-8' : 'application/json',
        ...copperHeaders,
        ...headers,
      },
      timeoutMs: 8_000,
      policy,
    })
  } catch {
    throw new AccountIdentityVerificationError()
  }
  if (
    response.status !== 200 ||
    !response.body ||
    typeof response.body !== 'object' ||
    Array.isArray(response.body)
  ) {
    // Which provider refused and how, without credentials or the provider's text: a failed
    // identity check otherwise leaves no trace (01.12.2026: MoySklad connects failed silently).
    console.warn(
      `[source-identity] ${JSON.stringify({ op: 'identity.refused', provider, status: response.status })}`,
    )
    throw new AccountIdentityVerificationError()
  }
  // Close /me/ may have an organizations list instead of a top-level org id.
  // Only one organization is unambiguous; never use the employee's user id.
  const closeOrgs = (response.body as Record<string, unknown>)['organizations']
  const closeOrg =
    provider === 'close' && Array.isArray(closeOrgs) && closeOrgs.length === 1
      ? closeOrgs[0]
      : undefined
  const closeId =
    closeOrg && typeof closeOrg === 'object' && !Array.isArray(closeOrg)
      ? (closeOrg as Record<string, unknown>)['id']
      : undefined
  const value =
    provider === 'close' && closeId !== undefined
      ? closeId
      : probe.key
          .split('.')
          .reduce<unknown>(
            (current, field) =>
              current && typeof current === 'object' && !Array.isArray(current)
                ? (current as Record<string, unknown>)[field]
                : undefined,
            response.body,
          )
  const canonical =
    typeof value === 'number' && Number.isSafeInteger(value)
      ? String(value)
      : typeof value === 'string'
        ? value
        : ''
  if (!probe.check.test(canonical)) throw new AccountIdentityVerificationError()
  if (provider === 'calendly' && config.resources[0]?.query['organization'] !== canonical)
    throw new AccountIdentityVerificationError()
  // Only UUIDs are canonicalized case-insensitively; merchant and token-derived
  // account IDs (Stripe/Square/Calendly) may be case-sensitive.
  const normalized =
    provider === 'moysklad' || provider === 'wildberries' ? canonical.toLowerCase() : canonical
  return `account:${provider}:${normalized}`
}

/**
 * Prevent a new verified REST connection from duplicating active pre-migration
 * sources whose source_identity is NULL. Only same-template sources are inspected:
 * distinct provider accounts remain independent, and disconnected history stays.
 *
 * All reads are tenant-scoped by the caller. A malformed/unverifiable same-template
 * legacy source blocks activation, rather than silently bypassing the new index.
 * No mutation or credential value is returned.
 */
export async function hasActiveLegacySourceDuplicate(
  connections: readonly Connection[],
  newConfig: RestConfig,
  newIdentity: string,
  readLegacyCredentials: (connectionId: string) => Promise<Readonly<Record<string, string>>>,
  policy: EgressPolicy,
  transport?: RestTransport,
): Promise<boolean> {
  for (const existing of connections) {
    // Older Pipedrive rows already have a hostname-based source_identity. They
    // must be rechecked against the authenticated company_id before a different
    // hostname or a different OAuth user silently creates the same source twice.
    const oldPipedriveIdentity =
      newConfig.template === 'pipedrive' &&
      existing.config?.['template'] === 'pipedrive' &&
      !existing.sourceIdentity?.startsWith('rest-api:account:pipedrive:')
    if (
      existing.providerKey !== REST_CONNECTOR_KEY ||
      existing.health.status === 'disconnected' ||
      (existing.sourceIdentity && !oldPipedriveIdentity) ||
      existing.config?.['template'] !== newConfig.template
    )
      continue
    const parsed = parseRestConfig(existing.config)
    if (!parsed.ok) throw new AccountIdentityVerificationError()

    let oldIdentity = oldPipedriveIdentity ? undefined : catalogDatasetIdentity(parsed.value)
    if (!oldIdentity) {
      try {
        const credentials = await readLegacyCredentials(existing.id)
        oldIdentity = await verifiedRemoteAccountIdentity(
          parsed.value,
          credentials,
          policy,
          transport,
        )
      } catch {
        // Never expose a provider error or secret from a historical credential.
        throw new AccountIdentityVerificationError()
      }
      if (!oldIdentity) throw new AccountIdentityVerificationError()
    }
    if (oldIdentity === newIdentity) return true
  }
  return false
}

/**
 * Reconnection cannot switch a source to a different authenticated tenant even
 * if both tokens target the same shared API URL and the REST resource map agrees.
 * Legacy rows with NULL source_identity must compare the old and new provider
 * accounts before rotating the credential; never assume NULL means identical.
 */
export async function reconnectMatchesAccount(
  config: RestConfig,
  storedIdentity: string | undefined,
  oldCredentials: Readonly<Record<string, string>> | undefined,
  nextCredentials: Readonly<Record<string, string>>,
  policy: EgressPolicy,
  transport: RestTransport = safeGetJson,
): Promise<boolean> {
  const next = await verifiedRemoteAccountIdentity(config, nextCredentials, policy, transport)
  if (!next) return true
  const legacyPipedrive =
    config.template === 'pipedrive' &&
    (storedIdentity?.startsWith('rest-api:catalog:pipedrive:') ||
      storedIdentity?.startsWith('catalog:pipedrive:'))
  const previous = legacyPipedrive
    ? oldCredentials
      ? await verifiedRemoteAccountIdentity(config, oldCredentials, policy, transport)
      : undefined
    : storedIdentity?.startsWith('rest-api:')
      ? storedIdentity.slice('rest-api:'.length)
      : (storedIdentity ??
        (oldCredentials
          ? await verifiedRemoteAccountIdentity(config, oldCredentials, policy, transport)
          : undefined))
  return previous === next
}
