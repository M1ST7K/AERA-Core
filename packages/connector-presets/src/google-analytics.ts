import {
  safeGetJson,
  type EgressPolicy,
  type JsonResponse,
  type SafeRequest,
} from '@aera/connector-rest'

import type { Localized } from './types'

/** Customer-facing production prerequisite shared by the exported GA4 preset/catalog. */
export const GOOGLE_ANALYTICS_SETUP_NOTES: Localized = {
  ru: 'Только через OAuth. В Google Cloud должны быть включены Google Analytics Data API и Google Analytics Admin API. Нужна настроенная электронная коммерция; данные GA4 не подтверждают оплату.',
  en: 'OAuth only. The Google Cloud project must enable both the Google Analytics Data API and Google Analytics Admin API. E-commerce must be set up; GA4 data never confirms a payment.',
}

export const GOOGLE_ANALYTICS_PROVIDER_ID = 'google-analytics' as const
export const GOOGLE_ANALYTICS_PRESET_ID = 'google-analytics' as const
export const GOOGLE_ANALYTICS_OAUTH_SCOPE =
  'https://www.googleapis.com/auth/analytics.readonly' as const

const ACCOUNT_SUMMARIES_URL = 'https://analyticsadmin.googleapis.com/v1beta/accountSummaries'
const MAX_PAGES = 10
const PAGE_SIZE = 200

export type GoogleAnalyticsProperty = {
  accountId: string
  accountName: string
  propertyId: string
  propertyName: string
  propertyType: string | null
}

export type GoogleAnalyticsTransport = (input: SafeRequest) => Promise<JsonResponse>

type PropertySummary = {
  property?: unknown
  displayName?: unknown
  propertyType?: unknown
}

type AccountSummary = {
  account?: unknown
  displayName?: unknown
  propertySummaries?: unknown
}

type AccountSummariesResponse = {
  accountSummaries?: unknown
  nextPageToken?: unknown
}

function numericResourceId(value: unknown, prefix: string): string | null {
  if (typeof value !== 'string') return null
  const match = new RegExp(`^${prefix}/([1-9]\\d*)$`).exec(value)
  return match?.[1] ?? null
}

function parseProperties(body: unknown): GoogleAnalyticsProperty[] {
  if (!body || typeof body !== 'object') return []
  const response = body as AccountSummariesResponse
  if (!Array.isArray(response.accountSummaries)) return []
  const properties: GoogleAnalyticsProperty[] = []
  for (const rawAccount of response.accountSummaries) {
    if (!rawAccount || typeof rawAccount !== 'object') continue
    const account = rawAccount as AccountSummary
    const accountId = numericResourceId(account.account, 'accounts')
    if (
      !accountId ||
      typeof account.displayName !== 'string' ||
      !Array.isArray(account.propertySummaries)
    )
      continue
    for (const rawProperty of account.propertySummaries) {
      if (!rawProperty || typeof rawProperty !== 'object') continue
      const property = rawProperty as PropertySummary
      const propertyId = numericResourceId(property.property, 'properties')
      if (!propertyId || typeof property.displayName !== 'string') continue
      properties.push({
        accountId,
        accountName: account.displayName.slice(0, 200),
        propertyId,
        propertyName: property.displayName.slice(0, 200),
        propertyType:
          typeof property.propertyType === 'string' ? property.propertyType.slice(0, 64) : null,
      })
    }
  }
  return properties
}

/** Lists GA4 properties visible to the OAuth user without allowing caller-controlled egress. */
export async function listGoogleAnalyticsProperties(options: {
  accessToken: string
  policy: EgressPolicy
  transport?: GoogleAnalyticsTransport
}): Promise<GoogleAnalyticsProperty[]> {
  const transport = options.transport ?? safeGetJson
  const found = new Map<string, GoogleAnalyticsProperty>()
  let pageToken: string | null = null

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(ACCOUNT_SUMMARIES_URL)
    url.searchParams.set('pageSize', String(PAGE_SIZE))
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await transport({
      url,
      headers: { authorization: `Bearer ${options.accessToken}`, accept: 'application/json' },
      policy: options.policy,
      timeoutMs: 15_000,
      maxBytes: 2 * 1024 * 1024,
    })
    if (response.status !== 200) throw new Error('GOOGLE_ANALYTICS_DISCOVERY_FAILED')
    for (const property of parseProperties(response.body)) {
      // Keep the first descriptor Google returned. A later page must not silently rename or
      // re-parent an already presented property if upstream pagination is eventually inconsistent.
      if (!found.has(property.propertyId)) found.set(property.propertyId, property)
    }

    const body = response.body as AccountSummariesResponse | null
    const next = body && typeof body.nextPageToken === 'string' ? body.nextPageToken : ''
    if (!next) break
    pageToken = next
    if (page === MAX_PAGES - 1) throw new Error('GOOGLE_ANALYTICS_DISCOVERY_TOO_LARGE')
  }

  return [...found.values()].sort(
    (a, b) =>
      a.accountName.localeCompare(b.accountName) || a.propertyName.localeCompare(b.propertyName),
  )
}
