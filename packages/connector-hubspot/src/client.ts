import { ConnectorError } from '@aera/connector-sdk'

export const HUBSPOT_API_VERSION = '2026-09'
export const HUBSPOT_API_BASE_URL = 'https://api.hubapi.com'
export const HUBSPOT_OAUTH_VERSION = '2026-03'
export const HUBSPOT_PAGE_SIZE = 100

export type HubSpotObjectType = 'contacts' | 'deals'

export type HubSpotRecord = {
  id: string
  createdAt: string
  updatedAt: string
  archived?: boolean
  properties: Record<string, string | null | undefined>
}

export type HubSpotPage = {
  results: HubSpotRecord[]
  paging?: { next?: { after?: string } }
}

export type HubSpotAccount = {
  portalId: number
  accountType?: string
  timeZone?: string
  companyCurrency?: string
}

export type HubSpotTokenResponse = {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type?: string
  hub_id?: number
  scopes?: string[]
}

export type HubSpotFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

const PROPERTIES: Record<HubSpotObjectType, readonly string[]> = {
  contacts: ['hs_lastmodifieddate'],
  deals: ['dealstage', 'amount', 'deal_currency_code', 'hs_lastmodifieddate'],
}

function retryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get('retry-after')
  if (!raw) return undefined
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds) : undefined
}

async function providerError(response: Response): Promise<never> {
  const safeMessage = `HubSpot request failed with HTTP ${response.status}`
  if (response.status === 401) throw new ConnectorError('AUTH_EXPIRED', safeMessage)
  if (response.status === 403) throw new ConnectorError('AUTH_SCOPE_MISSING', safeMessage)
  if (response.status === 429) {
    const retryAfter = retryAfterSeconds(response)
    throw new ConnectorError(
      'RATE_LIMITED',
      safeMessage,
      retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter },
    )
  }
  if (response.status >= 500) throw new ConnectorError('PROVIDER_UNAVAILABLE', safeMessage)
  throw new ConnectorError('VALIDATION_FAILED', safeMessage)
}

export class HubSpotClient {
  private readonly baseUrl: string
  private readonly fetchFn: HubSpotFetch

  constructor(options: { baseUrl?: string; fetchFn?: HubSpotFetch } = {}) {
    this.baseUrl = (options.baseUrl ?? HUBSPOT_API_BASE_URL).replace(/\/$/, '')
    this.fetchFn = options.fetchFn ?? fetch
  }

  private async json<T>(accessToken: string, path: string, init: RequestInit = {}): Promise<T> {
    let response: Response
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${accessToken}`,
          ...(init.body ? { 'content-type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
      })
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'HubSpot request failed')
    }
    if (!response.ok) await providerError(response)
    try {
      return (await response.json()) as T
    } catch {
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'HubSpot returned invalid JSON')
    }
  }

  private async tokenRequest(
    params: Record<string, string>,
    invalidGrantCode: 'AUTH_INVALID' | 'AUTH_REVOKED',
  ): Promise<HubSpotTokenResponse> {
    let response: Response
    try {
      response = await this.fetchFn(`${this.baseUrl}/oauth/${HUBSPOT_OAUTH_VERSION}/token`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(params).toString(),
      })
    } catch {
      throw new ConnectorError('PROVIDER_UNAVAILABLE', 'HubSpot OAuth token request failed')
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: unknown }
      if (response.status === 429) {
        const retryAfter = retryAfterSeconds(response)
        throw new ConnectorError(
          'RATE_LIMITED',
          'HubSpot OAuth token request was rate limited',
          retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter },
        )
      }
      if (body.error === 'invalid_grant')
        throw new ConnectorError(invalidGrantCode, 'HubSpot OAuth grant is no longer valid')
      if (body.error === 'invalid_client' || response.status === 401)
        throw new ConnectorError('AUTH_INVALID', 'HubSpot OAuth client credentials are invalid')
      if (response.status >= 500)
        throw new ConnectorError('PROVIDER_UNAVAILABLE', 'HubSpot OAuth service is unavailable')
      throw new ConnectorError('AUTH_INVALID', 'HubSpot OAuth token request was rejected')
    }
    const body = (await response.json().catch(() => null)) as HubSpotTokenResponse | null
    if (
      !body ||
      typeof body.access_token !== 'string' ||
      body.access_token.length === 0 ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0
    )
      throw new ConnectorError('PROVIDER_SCHEMA_CHANGED', 'HubSpot OAuth response is invalid')
    return body
  }

  exchangeAuthorizationCode(input: {
    clientId: string
    clientSecret: string
    redirectUri: string
    code: string
  }): Promise<HubSpotTokenResponse> {
    return this.tokenRequest(
      {
        grant_type: 'authorization_code',
        client_id: input.clientId,
        client_secret: input.clientSecret,
        redirect_uri: input.redirectUri,
        code: input.code,
      },
      'AUTH_INVALID',
    )
  }

  refreshToken(input: {
    clientId: string
    clientSecret: string
    refreshToken: string
  }): Promise<HubSpotTokenResponse> {
    return this.tokenRequest(
      {
        grant_type: 'refresh_token',
        client_id: input.clientId,
        client_secret: input.clientSecret,
        refresh_token: input.refreshToken,
      },
      'AUTH_REVOKED',
    )
  }

  account(accessToken: string): Promise<HubSpotAccount> {
    return this.json(accessToken, '/account-info/v3/details')
  }

  search(
    accessToken: string,
    objectType: HubSpotObjectType,
    input: { since: string; until: string; after: string | null },
  ): Promise<HubSpotPage> {
    const sinceMs = Date.parse(input.since)
    const untilMs = Date.parse(input.until)
    if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || sinceMs > untilMs)
      throw new ConnectorError('SYNC_CURSOR_INVALID', 'HubSpot sync window is invalid')

    return this.json(accessToken, `/crm/objects/${HUBSPOT_API_VERSION}/${objectType}/search`, {
      method: 'POST',
      body: JSON.stringify({
        limit: HUBSPOT_PAGE_SIZE,
        ...(input.after ? { after: input.after } : {}),
        properties: PROPERTIES[objectType],
        sorts: ['hs_lastmodifieddate'],
        filterGroups: [
          {
            filters: [
              {
                propertyName: 'hs_lastmodifieddate',
                operator: 'GTE',
                value: String(sinceMs),
              },
              {
                propertyName: 'hs_lastmodifieddate',
                operator: 'LTE',
                value: String(untilMs),
              },
            ],
          },
        ],
      }),
    })
  }
}
