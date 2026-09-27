import {
  ConnectorError,
  buildEnvelope,
  defineConnector,
  presentFieldsOf,
  readString,
  type ConnectorContext,
  type ConnectorDefinition,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import {
  HUBSPOT_API_VERSION,
  HUBSPOT_OAUTH_VERSION,
  HubSpotClient,
  type HubSpotFetch,
  type HubSpotObjectType,
  type HubSpotRecord,
} from './client'

export const HUBSPOT_CONNECTOR_KEY = 'hubspot'
export const HUBSPOT_CONNECTOR_VERSION = '0.1.0'
export const HUBSPOT_AUTHORIZATION_URL = 'https://app.hubspot.com/oauth/authorize'
export const HUBSPOT_REQUIRED_SCOPES = [
  'oauth',
  'crm.objects.contacts.read',
  'crm.objects.deals.read',
] as const

export type HubSpotOAuthApp = {
  clientId: string
  clientSecret: string
}

const HUBSPOT_CAPABILITIES = defineCapabilities({
  customers: true,
  opportunities: true,
  outcomes: true,
  expectedValue: true,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  customFields: true,
  customStatuses: true,
})

type CheckpointCursor = { v: 1; kind: 'checkpoint'; since: string }
type PageCursor = {
  v: 1
  kind: 'page'
  contactsAfter: string | null
  contactsDone: boolean
  dealsAfter: string | null
  dealsDone: boolean
  since: string
  until: string
}
type HubSpotCursor = CheckpointCursor | PageCursor

function encodeCursor(cursor: HubSpotCursor): string {
  return JSON.stringify(cursor)
}

function parseIso(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function decodeCursor(raw: string | null, fallbackSince: string): HubSpotCursor {
  if (raw === null) return { v: 1, kind: 'checkpoint', since: fallbackSince }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    const kind = value['kind']
    const since = value['since']
    if (value['v'] !== 1 || (kind !== 'checkpoint' && kind !== 'page')) throw new Error('shape')
    if (!parseIso(since)) throw new Error('since')
    if (kind === 'checkpoint') return { v: 1, kind: 'checkpoint', since }

    const until = value['until']
    const contactsAfter = value['contactsAfter']
    const contactsDone = value['contactsDone']
    const dealsAfter = value['dealsAfter']
    const dealsDone = value['dealsDone']
    if (
      !parseIso(until) ||
      (contactsAfter !== null && typeof contactsAfter !== 'string') ||
      typeof contactsDone !== 'boolean' ||
      (dealsAfter !== null && typeof dealsAfter !== 'string') ||
      typeof dealsDone !== 'boolean'
    )
      throw new Error('page')
    return {
      v: 1,
      kind: 'page',
      contactsAfter,
      contactsDone,
      dealsAfter,
      dealsDone,
      since,
      until,
    }
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'HubSpot sync cursor is invalid')
  }
}

function accessToken(ctx: ConnectorContext): string {
  if (ctx.credentials.status === 'expired')
    throw new ConnectorError('AUTH_EXPIRED', 'HubSpot credentials expired')
  if (ctx.credentials.status === 'revoked')
    throw new ConnectorError('AUTH_REVOKED', 'HubSpot credentials revoked')
  if (ctx.credentials.status === 'invalid')
    throw new ConnectorError('AUTH_INVALID', 'HubSpot credentials are invalid')
  const token = ctx.credentials.accessToken
  if (!token) throw new ConnectorError('AUTH_INVALID', 'HubSpot access token is missing')
  return token
}

function currencyExponent(currency: string): number | undefined {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits
  } catch {
    return undefined
  }
}

function majorAmountToMinor(value: string, currency: string): number | undefined {
  const exponent = currencyExponent(currency)
  if (exponent === undefined || !/^-?\d+(?:[.,]\d+)?$/.test(value.trim())) return undefined
  const negative = value.trim().startsWith('-')
  const unsigned = value.trim().replace(/^-/, '')
  const [whole = '0', fraction = ''] = unsigned.split(/[.,]/)
  if (fraction.length > exponent && /[1-9]/.test(fraction.slice(exponent))) return undefined
  const normalized = `${whole}${fraction.slice(0, exponent).padEnd(exponent, '0')}`
  const minor = BigInt(normalized || '0') * (negative ? -1n : 1n)
  const number = Number(minor)
  return Number.isSafeInteger(number) ? number : undefined
}

function recordEvent(
  record: HubSpotRecord,
  objectType: HubSpotObjectType,
  accountCurrency: string | undefined,
): RawConnectorEvent {
  const payload: Record<string, unknown> = { ...record.properties }
  if (accountCurrency && !payload.deal_currency_code) payload.account_currency = accountCurrency
  return {
    providerEntityType: objectType === 'contacts' ? 'contact' : 'deal',
    providerEntityId: record.id,
    eventType: record.archived ? 'deleted' : 'snapshot',
    occurredAt: record.updatedAt,
    providerVersion: record.updatedAt,
    payload,
  }
}

function accountCurrency(ctx: ConnectorContext): string | undefined {
  const value = ctx.config['accountCurrency']
  return typeof value === 'string' && /^[A-Za-z]{3}$/.test(value) ? value.toUpperCase() : undefined
}

export function createHubSpotConnector(
  options: { fetchFn?: HubSpotFetch; baseUrl?: string; oauth?: HubSpotOAuthApp } = {},
): ConnectorDefinition {
  const client = new HubSpotClient(options)

  return defineConnector({
    key: HUBSPOT_CONNECTOR_KEY,
    displayName: 'HubSpot CRM',
    version: HUBSPOT_CONNECTOR_VERSION,
    categories: ['crm', 'sales'],
    emits: ['customer', 'opportunity'],
    authStrategy: { kind: 'oauth2', scopes: [...HUBSPOT_REQUIRED_SCOPES] },
    capabilities: HUBSPOT_CAPABILITIES,

    getAuthorizationUrl(input) {
      if (!options.oauth)
        throw new ConnectorError('AUTH_INVALID', 'HubSpot OAuth app credentials are not configured')
      const url = new URL(HUBSPOT_AUTHORIZATION_URL)
      url.searchParams.set('client_id', options.oauth.clientId)
      url.searchParams.set('redirect_uri', input.redirectUri)
      url.searchParams.set('scope', HUBSPOT_REQUIRED_SCOPES.join(' '))
      url.searchParams.set('state', input.state)
      return url.toString()
    },

    async exchangeAuthorizationCode(input) {
      if (!options.oauth)
        throw new ConnectorError('AUTH_INVALID', 'HubSpot OAuth app credentials are not configured')
      const response = await client.exchangeAuthorizationCode({
        clientId: options.oauth.clientId,
        clientSecret: options.oauth.clientSecret,
        redirectUri: input.redirectUri,
        code: input.code,
      })
      if (!response.refresh_token)
        throw new ConnectorError(
          'PROVIDER_SCHEMA_CHANGED',
          'HubSpot OAuth response has no refresh token',
        )
      const grantedScopes = response.scopes ?? []
      const missing = HUBSPOT_REQUIRED_SCOPES.filter((scope) => !grantedScopes.includes(scope))
      if (missing.length > 0)
        throw new ConnectorError(
          'AUTH_SCOPE_MISSING',
          'HubSpot authorization did not grant required scopes',
        )
      const account = await client.account(response.access_token)
      const accountCurrency =
        typeof account.companyCurrency === 'string' && /^[A-Za-z]{3}$/.test(account.companyCurrency)
          ? account.companyCurrency.toUpperCase()
          : undefined
      return {
        credentials: {
          accessToken: response.access_token,
          refreshToken: response.refresh_token,
        },
        expiresAt: new Date(input.now().getTime() + response.expires_in * 1_000).toISOString(),
        grantedScopes,
        accountDescriptor: `HubSpot ${account.portalId}`,
        config: {
          hubId: account.portalId,
          ...(accountCurrency ? { accountCurrency } : {}),
          grantedScopes,
        },
      }
    },

    async testConnection(ctx) {
      try {
        const account = await client.account(accessToken(ctx))
        return {
          ok: true,
          accountDescriptor: `HubSpot ${account.portalId}`,
          capabilities: HUBSPOT_CAPABILITIES,
        }
      } catch (error) {
        if (error instanceof ConnectorError)
          return { ok: false, code: error.code, message: error.message }
        return { ok: false, code: 'PROVIDER_UNAVAILABLE', message: 'HubSpot validation failed' }
      }
    },

    async refreshCredentials(ctx) {
      if (!options.oauth)
        throw new ConnectorError('AUTH_INVALID', 'HubSpot OAuth app credentials are not configured')
      const refreshToken = ctx.credentials.refreshToken
      if (!refreshToken)
        throw new ConnectorError('AUTH_REVOKED', 'HubSpot refresh token is missing')
      const response = await client.refreshToken({
        clientId: options.oauth.clientId,
        clientSecret: options.oauth.clientSecret,
        refreshToken,
      })
      return {
        credentials: {
          accessToken: response.access_token,
          refreshToken: response.refresh_token ?? refreshToken,
        },
        expiresAt: new Date(ctx.now().getTime() + response.expires_in * 1_000).toISOString(),
        ...(response.scopes ? { grantedScopes: response.scopes } : {}),
      }
    },

    async startInitialSync(ctx) {
      return {
        cursor: encodeCursor({ v: 1, kind: 'checkpoint', since: ctx.historyFrom }),
        historyFrom: ctx.historyFrom,
        resources: ['contacts', 'deals'],
      }
    },

    async runIncrementalSync(ctx, cursor) {
      const token = accessToken(ctx)
      const decoded = decodeCursor(cursor, ctx.historyFrom)
      const page: PageCursor =
        decoded.kind === 'checkpoint'
          ? {
              v: 1,
              kind: 'page',
              contactsAfter: null,
              contactsDone: false,
              dealsAfter: null,
              dealsDone: false,
              since: decoded.since,
              until: ctx.now().toISOString(),
            }
          : decoded

      const [contacts, deals] = await Promise.all([
        page.contactsDone
          ? Promise.resolve(null)
          : client.search(token, 'contacts', {
              since: page.since,
              until: page.until,
              after: page.contactsAfter,
            }),
        page.dealsDone
          ? Promise.resolve(null)
          : client.search(token, 'deals', {
              since: page.since,
              until: page.until,
              after: page.dealsAfter,
            }),
      ])

      const events = [
        ...(contacts?.results ?? []).map((record) =>
          recordEvent(record, 'contacts', accountCurrency(ctx)),
        ),
        ...(deals?.results ?? []).map((record) =>
          recordEvent(record, 'deals', accountCurrency(ctx)),
        ),
      ]
      const next: PageCursor = {
        ...page,
        contactsAfter: contacts?.paging?.next?.after ?? null,
        contactsDone: page.contactsDone || !contacts?.paging?.next?.after,
        dealsAfter: deals?.paging?.next?.after ?? null,
        dealsDone: page.dealsDone || !deals?.paging?.next?.after,
      }
      if (!next.contactsDone || !next.dealsDone) {
        return { events, nextCursor: encodeCursor(next), hasMore: true }
      }
      return {
        events,
        nextCursor: encodeCursor({ v: 1, kind: 'checkpoint', since: page.until }),
        hasMore: false,
      }
    },

    async getSchemaMetadata() {
      return {
        entities: [
          {
            providerEntityType: 'contact',
            fields: [{ name: 'hs_lastmodifieddate', type: 'datetime' }],
          },
          {
            providerEntityType: 'deal',
            fields: [
              { name: 'dealstage', type: 'enumeration' },
              { name: 'amount', type: 'number' },
              { name: 'deal_currency_code', type: 'enumeration' },
              { name: 'hs_lastmodifieddate', type: 'datetime' },
            ],
          },
        ],
      }
    },

    async normalize({ envelope, payload }) {
      const presentFields = presentFieldsOf(payload)
      if (envelope.providerEntityType === 'contact') {
        return [
          buildEnvelope(envelope, {
            canonicalType: 'customer',
            attributes: { displayLabel: `HubSpot contact ${envelope.providerEntityId}` },
            presentFields,
          }),
        ]
      }
      if (envelope.providerEntityType !== 'deal') return []

      const currency =
        readString(payload, 'deal_currency_code') ?? readString(payload, 'account_currency')
      const amount = readString(payload, 'amount')
      const minor =
        currency && amount ? majorAmountToMinor(amount, currency.toUpperCase()) : undefined
      return [
        buildEnvelope(envelope, {
          canonicalType: 'opportunity',
          attributes:
            minor !== undefined && currency
              ? { expectedValue: { amountMinor: minor, currency: currency.toUpperCase() } }
              : {},
          nativeStatus: readString(payload, 'dealstage') ?? '',
          presentFields,
        }),
      ]
    },
  })
}

export const hubSpotConnector = createHubSpotConnector()

export const HUBSPOT_PROVIDER_METADATA = {
  apiVersion: HUBSPOT_API_VERSION,
  oauthTokenApiVersion: HUBSPOT_OAUTH_VERSION,
  requiredScopes: [...HUBSPOT_REQUIRED_SCOPES],
} as const
