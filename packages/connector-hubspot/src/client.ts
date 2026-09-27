import { ConnectorError } from '@aera/connector-sdk'

export const HUBSPOT_API_VERSION = '2026-09'
export const HUBSPOT_API_BASE_URL = 'https://api.hubapi.com'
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
