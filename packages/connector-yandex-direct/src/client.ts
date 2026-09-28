import { ConnectorError } from '@aera/connector-sdk'

export const YANDEX_DIRECT_API_VERSION = 'v501'
export const YANDEX_DIRECT_API_BASE_URL = 'https://api.direct.yandex.com/json/v501'
export const YANDEX_DIRECT_SANDBOX_BASE_URL = 'https://api-sandbox.direct.yandex.com/json/v501'
export const YANDEX_OAUTH_BASE_URL = 'https://oauth.yandex.com'
export const YANDEX_OAUTH_AUTHORIZE_URL = `${YANDEX_OAUTH_BASE_URL}/authorize`
export const YANDEX_OAUTH_TOKEN_URL = `${YANDEX_OAUTH_BASE_URL}/token`
export const YANDEX_DIRECT_SCOPE = 'direct:api'
export const YANDEX_DIRECT_DEFAULT_PAGE_SIZE = 1_000

export type YandexDirectFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>

export type YandexOAuthApp = {
  clientId: string
  clientSecret: string
}

export type YandexOAuthTokenResponse = {
  token_type?: string
  access_token: string
  refresh_token?: string
  expires_in: number
  scope?: string
}

export type YandexDirectAccount = {
  ClientId: number
  Login: string
  Currency?: string
  Type?: string
}

export type YandexReportRequest = {
  reportName: string
  dateFrom: string
  dateTo: string
  offset: number
  limit: number
  clientLogin?: string
}

export type YandexReportRow = {
  Date: string
  CampaignId: string
  AdNetworkType: string
  Cost: string
  Clicks: string
  Impressions: string
  Conversions: string
  Revenue: string
}

export type YandexReportPage = {
  rows: YandexReportRow[]
  requestId: string | null
}

type DirectApiError = {
  error?: {
    request_id?: string
    error_code?: number
    error_string?: string
    error_detail?: string
  }
}

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get('retryIn') ?? response.headers.get('retry-after')
  if (!raw) return undefined
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined
}

function directErrorCode(errorCode: number | undefined, status: number): ConnectorError {
  if (errorCode === 53 || errorCode === 1002 || status === 401)
    return new ConnectorError('AUTH_EXPIRED', 'Yandex Direct OAuth token is invalid or expired')
  if (
    errorCode === 54 ||
    errorCode === 58 ||
    errorCode === 3000 ||
    errorCode === 3001 ||
    status === 403
  )
    return new ConnectorError('AUTH_SCOPE_MISSING', 'Yandex Direct API access is not available')
  if (errorCode === 152 || errorCode === 506 || status === 429)
    return new ConnectorError('RATE_LIMITED', 'Yandex Direct request limit reached')
  if (errorCode === 52 || (errorCode !== undefined && errorCode >= 1000 && errorCode < 2000))
    return new ConnectorError('PROVIDER_UNAVAILABLE', 'Yandex Direct is temporarily unavailable')
  if (status >= 500)
    return new ConnectorError('PROVIDER_UNAVAILABLE', 'Yandex Direct is temporarily unavailable')
  return new ConnectorError('VALIDATION_FAILED', 'Yandex Direct rejected the request')
}

async function parseDirectError(response: Response): Promise<ConnectorError> {
  const body = (await response.json().catch(() => ({}))) as DirectApiError
  const error = directErrorCode(body.error?.error_code, response.status)
  const retryAfter = retryAfterSeconds(response)
  return retryAfter === undefined
    ? error
    : new ConnectorError(error.code, error.message, { retryAfterSeconds: retryAfter })
}

function parseTsvLine(line: string): string[] {
  const values: string[] = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!
    if (char === '"') {
      if (quoted && line[index + 1] === '"') {
        current += '"'
        index += 1
      } else {
        quoted = !quoted
      }
      continue
    }
    if (char === '\t' && !quoted) {
      values.push(current)
      current = ''
      continue
    }
    current += char
  }
  values.push(current)
  return values
}

export function parseYandexReportTsv(tsv: string): YandexReportRow[] {
  const lines = tsv
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
  if (lines.length === 0) return []
  const header = parseTsvLine(lines[0]!)
  const expected = [
    'Date',
    'CampaignId',
    'AdNetworkType',
    'Cost',
    'Clicks',
    'Impressions',
    'Conversions',
    'Revenue',
  ]
  if (header.length !== expected.length || header.some((value, index) => value !== expected[index]))
    throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Yandex Direct report columns changed')

  return lines.slice(1).map((line) => {
    const values = parseTsvLine(line)
    if (values.length !== expected.length)
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Yandex Direct report row is invalid')
    return Object.fromEntries(
      expected.map((field, index) => [field, values[index] ?? '']),
    ) as YandexReportRow
  })
}

export class YandexDirectClient {
  private readonly baseUrl: string
  private readonly oauthBaseUrl: string
  private readonly fetchFn: YandexDirectFetch

  constructor(
    options: { baseUrl?: string; oauthBaseUrl?: string; fetchFn?: YandexDirectFetch } = {},
  ) {
    this.baseUrl = (options.baseUrl ?? YANDEX_DIRECT_API_BASE_URL).replace(/\/$/, '')
    this.oauthBaseUrl = (options.oauthBaseUrl ?? YANDEX_OAUTH_BASE_URL).replace(/\/$/, '')
    this.fetchFn = options.fetchFn ?? fetch
  }

  private async tokenRequest(
    params: Record<string, string>,
    invalidGrantCode: 'AUTH_INVALID' | 'AUTH_REVOKED',
  ): Promise<YandexOAuthTokenResponse> {
    let response: Response
    try {
      response = await this.fetchFn(`${this.oauthBaseUrl}/token`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(params).toString(),
      })
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Yandex OAuth request failed')
    }

    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: unknown }
      if (body.error === 'invalid_grant')
        throw new ConnectorError(invalidGrantCode, 'Yandex OAuth grant is no longer valid')
      if (body.error === 'invalid_client' || response.status === 401)
        throw new ConnectorError('AUTH_INVALID', 'Yandex OAuth client credentials are invalid')
      if (response.status === 429) {
        const retryAfter = retryAfterSeconds(response)
        throw new ConnectorError(
          'RATE_LIMITED',
          'Yandex OAuth request was rate limited',
          retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter },
        )
      }
      if (response.status >= 500)
        throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Yandex OAuth is unavailable')
      throw new ConnectorError('AUTH_INVALID', 'Yandex OAuth request was rejected')
    }

    const body = (await response.json().catch(() => null)) as YandexOAuthTokenResponse | null
    if (
      !body ||
      typeof body.access_token !== 'string' ||
      body.access_token.length === 0 ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0
    )
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Yandex OAuth response is invalid')
    return body
  }

  exchangeAuthorizationCode(input: {
    clientId: string
    clientSecret: string
    code: string
  }): Promise<YandexOAuthTokenResponse> {
    return this.tokenRequest(
      {
        grant_type: 'authorization_code',
        code: input.code,
        client_id: input.clientId,
        client_secret: input.clientSecret,
      },
      'AUTH_INVALID',
    )
  }

  refreshToken(input: {
    clientId: string
    clientSecret: string
    refreshToken: string
  }): Promise<YandexOAuthTokenResponse> {
    return this.tokenRequest(
      {
        grant_type: 'refresh_token',
        refresh_token: input.refreshToken,
        client_id: input.clientId,
        client_secret: input.clientSecret,
      },
      'AUTH_REVOKED',
    )
  }

  private async directJson<T>(
    accessToken: string,
    path: string,
    body: Record<string, unknown>,
    clientLogin?: string,
  ): Promise<T> {
    let response: Response
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'accept-language': 'en',
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          ...(clientLogin ? { 'client-login': clientLogin } : {}),
        },
        body: JSON.stringify(body),
      })
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Yandex Direct request failed')
    }
    const parsed = (await response
      .clone()
      .json()
      .catch(() => null)) as DirectApiError | null
    if (!response.ok || parsed?.error) throw await parseDirectError(response)
    try {
      return (await response.json()) as T
    } catch {
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'Yandex Direct returned invalid JSON')
    }
  }

  async account(accessToken: string, clientLogin?: string): Promise<YandexDirectAccount> {
    const response = await this.directJson<{
      result?: { Clients?: YandexDirectAccount[] }
    }>(
      accessToken,
      '/clients',
      { method: 'get', params: { FieldNames: ['ClientId', 'Login', 'Currency', 'Type'] } },
      clientLogin,
    )
    const account = response.result?.Clients?.[0]
    if (
      !account ||
      !Number.isFinite(account.ClientId) ||
      typeof account.Login !== 'string' ||
      account.Login.length === 0
    )
      throw new ConnectorError(
        'PROVIDER_SCHEMA_CHANGED',
        'Yandex Direct client response is invalid',
      )
    return account
  }

  async report(accessToken: string, input: YandexReportRequest): Promise<YandexReportPage> {
    const request = {
      params: {
        SelectionCriteria: { DateFrom: input.dateFrom, DateTo: input.dateTo },
        FieldNames: [
          'Date',
          'CampaignId',
          'AdNetworkType',
          'Cost',
          'Clicks',
          'Impressions',
          'Conversions',
          'Revenue',
        ],
        Page: { Limit: input.limit, Offset: input.offset },
        OrderBy: [{ Field: 'Date' }, { Field: 'CampaignId' }, { Field: 'AdNetworkType' }],
        ReportName: input.reportName,
        ReportType: 'CUSTOM_REPORT',
        DateRangeType: 'CUSTOM_DATE',
        Format: 'TSV',
        IncludeVAT: 'YES',
        IncludeDiscount: 'YES',
      },
    }

    let response: Response
    try {
      response = await this.fetchFn(`${this.baseUrl}/reports`, {
        method: 'POST',
        headers: {
          accept: 'text/tab-separated-values',
          'accept-language': 'en',
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          processingMode: 'auto',
          returnMoneyInMicros: 'false',
          skipReportHeader: 'true',
          skipReportSummary: 'true',
          ...(input.clientLogin ? { 'client-login': input.clientLogin } : {}),
        },
        body: JSON.stringify(request),
      })
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'Yandex Direct report request failed')
    }

    if (response.status === 201 || response.status === 202) {
      throw new ConnectorError('RATE_LIMITED', 'Yandex Direct report is still being generated', {
        retryAfterSeconds: retryAfterSeconds(response) ?? 60,
      })
    }
    if (!response.ok) throw await parseDirectError(response)

    const text = await response.text()
    if (text.trim().startsWith('{')) {
      try {
        const body = JSON.parse(text) as DirectApiError
        if (body.error) throw directErrorCode(body.error.error_code, response.status)
      } catch (error) {
        if (error instanceof ConnectorError) throw error
      }
    }
    return {
      rows: parseYandexReportTsv(text),
      requestId: response.headers.get('requestid'),
    }
  }
}
