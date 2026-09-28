import {
  ConnectorError,
  buildEnvelope,
  defineConnector,
  presentFieldsOf,
  readString,
  sha256,
  type ConnectorContext,
  type ConnectorDefinition,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import {
  YANDEX_DIRECT_API_VERSION,
  YANDEX_DIRECT_DEFAULT_PAGE_SIZE,
  YANDEX_DIRECT_SCOPE,
  YANDEX_OAUTH_AUTHORIZE_URL,
  YandexDirectClient,
  type YandexDirectFetch,
  type YandexOAuthApp,
  type YandexReportRow,
} from './client'

export const YANDEX_DIRECT_CONNECTOR_KEY = 'yandex_direct'
export const YANDEX_DIRECT_CONNECTOR_VERSION = '1.0.0'
export const YANDEX_DIRECT_LOOKBACK_DAYS = 7

export const YANDEX_DIRECT_CAPABILITIES = defineCapabilities({
  advertisingPerformance: true,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
})

type CheckpointCursor = { v: 1; kind: 'checkpoint'; since: string }
type PageCursor = {
  v: 1
  kind: 'page'
  dateFrom: string
  dateTo: string
  offset: number
}
type YandexDirectCursor = CheckpointCursor | PageCursor

function encodeCursor(cursor: YandexDirectCursor): string {
  return JSON.stringify(cursor)
}

function dateOnly(value: string): string {
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed))
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Yandex Direct cursor contains invalid date')
  return new Date(parsed).toISOString().slice(0, 10)
}

function shiftDate(date: string, days: number): string {
  const parsed = Date.parse(`${date}T00:00:00.000Z`)
  if (!Number.isFinite(parsed))
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Yandex Direct cursor contains invalid date')
  return new Date(parsed + days * 86_400_000).toISOString().slice(0, 10)
}

function maxDate(a: string, b: string): string {
  return a >= b ? a : b
}

function decodeCursor(raw: string | null, historyFrom: string, now: Date): YandexDirectCursor {
  const fallback = dateOnly(historyFrom)
  if (raw === null) return { v: 1, kind: 'checkpoint', since: fallback }
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    if (value['v'] !== 1) throw new Error('version')
    if (value['kind'] === 'checkpoint') {
      const since = value['since']
      if (typeof since !== 'string') throw new Error('since')
      return { v: 1, kind: 'checkpoint', since: dateOnly(since) }
    }
    if (value['kind'] === 'page') {
      const dateFrom = value['dateFrom']
      const dateTo = value['dateTo']
      const offset = value['offset']
      if (
        typeof dateFrom !== 'string' ||
        typeof dateTo !== 'string' ||
        !Number.isInteger(offset) ||
        (offset as number) < 0
      )
        throw new Error('page')
      const from = dateOnly(dateFrom)
      const to = dateOnly(dateTo)
      if (from > to || to > dateOnly(now.toISOString())) throw new Error('range')
      return { v: 1, kind: 'page', dateFrom: from, dateTo: to, offset: offset as number }
    }
    throw new Error('kind')
  } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Yandex Direct sync cursor is invalid')
  }
}

function accessToken(ctx: ConnectorContext): string {
  if (ctx.credentials.status === 'expired')
    throw new ConnectorError('AUTH_EXPIRED', 'Yandex Direct credentials expired')
  if (ctx.credentials.status === 'revoked')
    throw new ConnectorError('AUTH_REVOKED', 'Yandex Direct credentials revoked')
  if (ctx.credentials.status === 'invalid')
    throw new ConnectorError('AUTH_INVALID', 'Yandex Direct credentials are invalid')
  const token = ctx.credentials.accessToken
  if (!token) throw new ConnectorError('AUTH_INVALID', 'Yandex Direct access token is missing')
  return token
}

function clientLogin(ctx: ConnectorContext): string | undefined {
  const value = ctx.config['clientLogin']
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function accountCurrency(ctx: ConnectorContext): string {
  const value = ctx.config['accountCurrency']
  if (typeof value !== 'string' || !/^[A-Za-z]{3}$/.test(value))
    throw new ConnectorError(
      'VALIDATION_FAILED',
      'Yandex Direct account currency is missing; agency client selection may be required',
    )
  return value.toUpperCase()
}

function currencyExponent(currency: string): number | undefined {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits
  } catch {
    return undefined
  }
}

function decimal(value: string, field: string): number {
  if (value === '--') return 0
  const normalized = value.trim().replace(',', '.')
  if (!/^-?\d+(?:\.\d+)?$/.test(normalized))
    throw new ConnectorError('NORMALIZATION_FAILED', `Yandex Direct ${field} is invalid`)
  const parsed = Number(normalized)
  if (!Number.isFinite(parsed))
    throw new ConnectorError('NORMALIZATION_FAILED', `Yandex Direct ${field} is invalid`)
  return parsed
}

function nonNegativeDecimal(value: string, field: string): number {
  const parsed = decimal(value, field)
  if (parsed < 0)
    throw new ConnectorError('NORMALIZATION_FAILED', `Yandex Direct ${field} is negative`)
  return parsed
}

function majorToMinor(value: string, currency: string, field: string): number {
  if (value === '--')
    throw new ConnectorError('NORMALIZATION_FAILED', `Yandex Direct ${field} is missing`)
  const exponent = currencyExponent(currency)
  if (exponent === undefined)
    throw new ConnectorError('NORMALIZATION_FAILED', 'Yandex Direct currency is invalid')
  const normalized = value.trim().replace(',', '.')
  if (!/^-?\d+(?:\.\d+)?$/.test(normalized))
    throw new ConnectorError('NORMALIZATION_FAILED', `Yandex Direct ${field} is invalid`)
  const negative = normalized.startsWith('-')
  const unsigned = normalized.replace(/^-/, '')
  const [whole = '0', fraction = ''] = unsigned.split('.')
  if (fraction.length > exponent && /[1-9]/.test(fraction.slice(exponent)))
    throw new ConnectorError(
      'NORMALIZATION_FAILED',
      `Yandex Direct ${field} has unsupported precision`,
    )
  const digits = `${whole}${fraction.slice(0, exponent).padEnd(exponent, '0')}`
  const minor = BigInt(digits || '0') * (negative ? -1n : 1n)
  const result = Number(minor)
  if (!Number.isSafeInteger(result))
    throw new ConnectorError('NORMALIZATION_FAILED', `Yandex Direct ${field} is too large`)
  if (result < 0)
    throw new ConnectorError('NORMALIZATION_FAILED', `Yandex Direct ${field} is negative`)
  return result
}

function rowEvent(row: YandexReportRow, currency: string): RawConnectorEvent {
  const date = dateOnly(row.Date)
  const campaignId = row.CampaignId.trim()
  const network = row.AdNetworkType.trim()
  if (!campaignId)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Yandex Direct report has no CampaignId')
  if (!network)
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Yandex Direct report has no AdNetworkType')
  const payload = {
    date,
    campaignId,
    network,
    cost: row.Cost,
    clicks: row.Clicks,
    impressions: row.Impressions,
    conversions: row.Conversions,
    revenue: row.Revenue,
    currency,
  }
  const version = sha256(JSON.stringify(payload))
  return {
    providerEntityType: 'campaign_performance',
    providerEntityId: `${date}:${campaignId}:${network}`,
    eventType: 'snapshot',
    occurredAt: `${date}T00:00:00.000Z`,
    providerVersion: version,
    payload,
  }
}

function reportName(
  connectionId: string,
  dateFrom: string,
  dateTo: string,
  offset: number,
): string {
  return `AERA-${sha256([connectionId, dateFrom, dateTo, String(offset)].join('|')).slice(0, 20)}`
}

function grantedScopes(scope: string | undefined): string[] {
  if (!scope?.trim()) return [YANDEX_DIRECT_SCOPE]
  const scopes = scope
    .split(/[\s,]+/)
    .map((item) => item.trim())
    .filter(Boolean)
  if (!scopes.includes(YANDEX_DIRECT_SCOPE))
    throw new ConnectorError(
      'AUTH_SCOPE_MISSING',
      'Yandex OAuth grant does not include Direct API access',
    )
  return scopes
}

export function createYandexDirectConnector(
  options: {
    fetchFn?: YandexDirectFetch
    baseUrl?: string
    oauthBaseUrl?: string
    oauth?: YandexOAuthApp
    pageSize?: number
    lookbackDays?: number
  } = {},
): ConnectorDefinition {
  const client = new YandexDirectClient(options)
  const pageSize = Math.max(
    1,
    Math.min(10_000, Math.floor(options.pageSize ?? YANDEX_DIRECT_DEFAULT_PAGE_SIZE)),
  )
  const lookbackDays = Math.max(
    1,
    Math.min(30, Math.floor(options.lookbackDays ?? YANDEX_DIRECT_LOOKBACK_DAYS)),
  )

  const runIncremental = async (
    ctx: ConnectorContext,
    cursor: string | null,
  ): Promise<SyncBatch> => {
    const token = accessToken(ctx)
    const currency = accountCurrency(ctx)
    const decoded = decodeCursor(cursor, ctx.historyFrom, ctx.now())
    const page: PageCursor =
      decoded.kind === 'page'
        ? decoded
        : {
            v: 1,
            kind: 'page',
            dateFrom: maxDate(dateOnly(ctx.historyFrom), decoded.since),
            dateTo: dateOnly(ctx.now().toISOString()),
            offset: 0,
          }

    if (page.dateFrom > page.dateTo) {
      return {
        events: [],
        nextCursor: encodeCursor({ v: 1, kind: 'checkpoint', since: page.dateFrom }),
        hasMore: false,
      }
    }

    const login = clientLogin(ctx)
    const report = await client.report(token, {
      reportName: reportName(ctx.connectionId, page.dateFrom, page.dateTo, page.offset),
      dateFrom: page.dateFrom,
      dateTo: page.dateTo,
      offset: page.offset,
      limit: pageSize,
      ...(login ? { clientLogin: login } : {}),
    })
    const events = report.rows.map((row) => rowEvent(row, currency))
    if (report.rows.length >= pageSize) {
      return {
        events,
        nextCursor: encodeCursor({ ...page, offset: page.offset + report.rows.length }),
        hasMore: true,
      }
    }

    const lookbackStart = shiftDate(page.dateTo, -(lookbackDays - 1))
    return {
      events,
      nextCursor: encodeCursor({
        v: 1,
        kind: 'checkpoint',
        since: maxDate(dateOnly(ctx.historyFrom), lookbackStart),
      }),
      hasMore: false,
    }
  }

  const connector = defineConnector({
    key: YANDEX_DIRECT_CONNECTOR_KEY,
    displayName: 'Yandex Direct',
    version: YANDEX_DIRECT_CONNECTOR_VERSION,
    categories: ['advertising'],
    emits: ['ad_performance'],
    authStrategy: { kind: 'oauth2', scopes: [YANDEX_DIRECT_SCOPE] },
    capabilities: YANDEX_DIRECT_CAPABILITIES,

    getAuthorizationUrl(input) {
      if (!options.oauth)
        throw new ConnectorError(
          'AUTH_INVALID',
          'Yandex Direct OAuth app credentials are not configured',
        )
      const url = new URL(YANDEX_OAUTH_AUTHORIZE_URL)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', options.oauth.clientId)
      url.searchParams.set('redirect_uri', input.redirectUri)
      url.searchParams.set('scope', YANDEX_DIRECT_SCOPE)
      url.searchParams.set('state', input.state)
      return url.toString()
    },

    async exchangeAuthorizationCode(input) {
      if (!options.oauth)
        throw new ConnectorError(
          'AUTH_INVALID',
          'Yandex Direct OAuth app credentials are not configured',
        )
      const response = await client.exchangeAuthorizationCode({
        clientId: options.oauth.clientId,
        clientSecret: options.oauth.clientSecret,
        code: input.code,
      })
      if (!response.refresh_token)
        throw new ConnectorError(
          'PROVIDER_SCHEMA_CHANGED',
          'Yandex OAuth response has no refresh token',
        )
      const account = await client.account(response.access_token)
      if (!account.Currency)
        throw new ConnectorError(
          'VALIDATION_FAILED',
          'Yandex Direct agency accounts require advertiser selection before activation',
        )
      const currency = account.Currency.toUpperCase()
      if (!/^[A-Z]{3}$/.test(currency))
        throw new ConnectorError(
          'PROVIDER_SCHEMA_CHANGED',
          'Yandex Direct account currency is invalid',
        )
      return {
        credentials: {
          accessToken: response.access_token,
          refreshToken: response.refresh_token,
        },
        expiresAt: new Date(input.now().getTime() + response.expires_in * 1_000).toISOString(),
        grantedScopes: grantedScopes(response.scope),
        accountDescriptor: `Yandex Direct ${account.Login}`,
        config: {
          directClientId: account.ClientId,
          accountCurrency: currency,
          accountLogin: account.Login,
          reportLookbackDays: lookbackDays,
        },
      }
    },

    async testConnection(ctx) {
      try {
        const account = await client.account(accessToken(ctx), clientLogin(ctx))
        if (!account.Currency && !ctx.config['accountCurrency'])
          throw new ConnectorError(
            'VALIDATION_FAILED',
            'Yandex Direct advertiser currency is unavailable',
          )
        return {
          ok: true,
          accountDescriptor: `Yandex Direct ${account.Login}`,
          capabilities: YANDEX_DIRECT_CAPABILITIES,
        }
      } catch (error) {
        if (error instanceof ConnectorError)
          return { ok: false, code: error.code, message: error.message }
        return {
          ok: false,
          code: 'PROVIDER_UNAVAILABLE',
          message: 'Yandex Direct validation failed',
        }
      }
    },

    async refreshCredentials(ctx) {
      if (!options.oauth)
        throw new ConnectorError(
          'AUTH_INVALID',
          'Yandex Direct OAuth app credentials are not configured',
        )
      const refreshToken = ctx.credentials.refreshToken
      if (!refreshToken)
        throw new ConnectorError('AUTH_REVOKED', 'Yandex Direct refresh token is missing')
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
        grantedScopes: grantedScopes(response.scope),
      }
    },

    async startInitialSync(ctx) {
      accountCurrency(ctx)
      return {
        cursor: encodeCursor({ v: 1, kind: 'checkpoint', since: dateOnly(ctx.historyFrom) }),
        historyFrom: ctx.historyFrom,
        resources: ['campaign_performance'],
      }
    },

    runIncrementalSync: runIncremental,

    reconcile: runIncremental,

    async getSchemaMetadata() {
      return {
        entities: [
          {
            providerEntityType: 'campaign_performance',
            fields: [
              { name: 'date', type: 'date' },
              { name: 'campaignId', type: 'string' },
              { name: 'network', type: 'string' },
              { name: 'cost', type: 'money_major' },
              { name: 'clicks', type: 'number' },
              { name: 'impressions', type: 'number' },
              { name: 'conversions', type: 'number' },
              { name: 'revenue', type: 'money_major_optional' },
              { name: 'currency', type: 'currency' },
            ],
          },
        ],
      }
    },

    async normalize({ envelope, payload }) {
      if (envelope.providerEntityType !== 'campaign_performance') return []
      const campaignId = readString(payload, 'campaignId')
      const network = readString(payload, 'network')
      const currency = readString(payload, 'currency')?.toUpperCase()
      const cost = readString(payload, 'cost')
      if (!campaignId || !network || !currency || !cost)
        throw new ConnectorError(
          'NORMALIZATION_FAILED',
          'Yandex Direct performance record is incomplete',
        )
      if (!/^[A-Z]{3}$/.test(currency))
        throw new ConnectorError('NORMALIZATION_FAILED', 'Yandex Direct currency is invalid')

      const revenue = readString(payload, 'revenue')
      const nativeStatus = readString(payload, 'status') ?? readString(payload, 'state')
      return [
        buildEnvelope(envelope, {
          canonicalType: 'ad_performance',
          attributes: {
            campaignId,
            network,
            impressions: nonNegativeDecimal(String(payload['impressions'] ?? '0'), 'Impressions'),
            clicks: nonNegativeDecimal(String(payload['clicks'] ?? '0'), 'Clicks'),
            spend: { amountMinor: majorToMinor(cost, currency, 'Cost'), currency },
            conversions: nonNegativeDecimal(String(payload['conversions'] ?? '0'), 'Conversions'),
            ...(revenue && revenue !== '--'
              ? {
                  conversionValue: {
                    amountMinor: majorToMinor(revenue, currency, 'Revenue'),
                    currency,
                  },
                }
              : {}),
          },
          ...(nativeStatus ? { nativeStatus } : {}),
          presentFields: presentFieldsOf(payload),
        }),
      ]
    },
  })

  return connector
}

export const yandexDirectConnector = createYandexDirectConnector()

export const YANDEX_DIRECT_PROVIDER_METADATA = {
  apiVersion: YANDEX_DIRECT_API_VERSION,
  requiredScopes: [YANDEX_DIRECT_SCOPE],
  reportFields: [
    'Date',
    'CampaignId',
    'AdNetworkType',
    'Cost',
    'Clicks',
    'Impressions',
    'Conversions',
    'Revenue',
  ],
  reportMoneyInMicros: false,
  snapshotLookbackDays: YANDEX_DIRECT_LOOKBACK_DAYS,
} as const
