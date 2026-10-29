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
const ACCOUNTS_URL = 'https://analyticsadmin.googleapis.com/v1beta/accounts'
const PROPERTIES_URL = 'https://analyticsadmin.googleapis.com/v1beta/properties'
const MAX_PAGES = 10
const PAGE_SIZE = 200
const MAX_FALLBACK_ACCOUNTS = 100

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

type AccountResource = {
  name?: unknown
  displayName?: unknown
}

type AccountsResponse = {
  accounts?: unknown
  nextPageToken?: unknown
}

type PropertyResource = {
  name?: unknown
  displayName?: unknown
  propertyType?: unknown
}

type PropertiesResponse = {
  properties?: unknown
  nextPageToken?: unknown
}

type AccountDescriptor = { accountId: string; accountName: string }

function numericResourceId(value: unknown, prefix: string): string | null {
  if (typeof value !== 'string') return null
  const match = new RegExp(`^${prefix}/([1-9]\\d*)$`).exec(value)
  return match?.[1] ?? null
}

function parseSummaryPage(body: unknown): {
  accounts: AccountDescriptor[]
  properties: GoogleAnalyticsProperty[]
} {
  if (!body || typeof body !== 'object') return { accounts: [], properties: [] }
  const response = body as AccountSummariesResponse
  if (!Array.isArray(response.accountSummaries)) return { accounts: [], properties: [] }
  const accounts: AccountDescriptor[] = []
  const properties: GoogleAnalyticsProperty[] = []
  for (const rawAccount of response.accountSummaries) {
    if (!rawAccount || typeof rawAccount !== 'object') continue
    const account = rawAccount as AccountSummary
    const accountId = numericResourceId(account.account, 'accounts')
    if (!accountId || typeof account.displayName !== 'string') continue
    const accountName = account.displayName.slice(0, 200)
    accounts.push({ accountId, accountName })
    if (!Array.isArray(account.propertySummaries)) continue
    for (const rawProperty of account.propertySummaries) {
      if (!rawProperty || typeof rawProperty !== 'object') continue
      const property = rawProperty as PropertySummary
      const propertyId = numericResourceId(property.property, 'properties')
      if (!propertyId || typeof property.displayName !== 'string') continue
      properties.push({
        accountId,
        accountName,
        propertyId,
        propertyName: property.displayName.slice(0, 200),
        propertyType:
          typeof property.propertyType === 'string' ? property.propertyType.slice(0, 64) : null,
      })
    }
  }
  return { accounts, properties }
}

function parseAccounts(body: unknown): AccountDescriptor[] {
  if (!body || typeof body !== 'object') return []
  const response = body as AccountsResponse
  if (!Array.isArray(response.accounts)) return []
  const accounts: AccountDescriptor[] = []
  for (const rawAccount of response.accounts) {
    if (!rawAccount || typeof rawAccount !== 'object') continue
    const account = rawAccount as AccountResource
    const accountId = numericResourceId(account.name, 'accounts')
    if (!accountId || typeof account.displayName !== 'string') continue
    accounts.push({ accountId, accountName: account.displayName.slice(0, 200) })
  }
  return accounts
}

function parsePropertyResources(
  body: unknown,
  account: AccountDescriptor,
): GoogleAnalyticsProperty[] {
  if (!body || typeof body !== 'object') return []
  const response = body as PropertiesResponse
  if (!Array.isArray(response.properties)) return []
  const properties: GoogleAnalyticsProperty[] = []
  for (const rawProperty of response.properties) {
    if (!rawProperty || typeof rawProperty !== 'object') continue
    const property = rawProperty as PropertyResource
    const propertyId = numericResourceId(property.name, 'properties')
    if (!propertyId || typeof property.displayName !== 'string') continue
    properties.push({
      accountId: account.accountId,
      accountName: account.accountName,
      propertyId,
      propertyName: property.displayName.slice(0, 200),
      propertyType:
        typeof property.propertyType === 'string' ? property.propertyType.slice(0, 64) : null,
    })
  }
  return properties
}

async function getPage(options: {
  transport: GoogleAnalyticsTransport
  url: URL
  accessToken: string
  policy: EgressPolicy
}): Promise<JsonResponse> {
  const response = await options.transport({
    url: options.url,
    headers: { authorization: `Bearer ${options.accessToken}`, accept: 'application/json' },
    policy: options.policy,
    timeoutMs: 15_000,
    maxBytes: 2 * 1024 * 1024,
  })
  if (response.status !== 200) throw new Error('GOOGLE_ANALYTICS_DISCOVERY_FAILED')
  return response
}

async function listAccessibleAccounts(options: {
  transport: GoogleAnalyticsTransport
  accessToken: string
  policy: EgressPolicy
}): Promise<AccountDescriptor[]> {
  const accounts = new Map<string, AccountDescriptor>()
  let pageToken: string | null = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(ACCOUNTS_URL)
    url.searchParams.set('pageSize', String(PAGE_SIZE))
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await getPage({ ...options, url })
    for (const account of parseAccounts(response.body)) {
      if (!accounts.has(account.accountId)) accounts.set(account.accountId, account)
    }
    const body = response.body as AccountsResponse | null
    const next = body && typeof body.nextPageToken === 'string' ? body.nextPageToken : ''
    if (!next) break
    pageToken = next
    if (page === MAX_PAGES - 1) throw new Error('GOOGLE_ANALYTICS_DISCOVERY_TOO_LARGE')
  }
  return [...accounts.values()]
}

async function listPropertiesForAccount(options: {
  transport: GoogleAnalyticsTransport
  accessToken: string
  policy: EgressPolicy
  account: AccountDescriptor
}): Promise<GoogleAnalyticsProperty[]> {
  const properties = new Map<string, GoogleAnalyticsProperty>()
  let pageToken: string | null = null
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(PROPERTIES_URL)
    url.searchParams.set('filter', `parent:accounts/${options.account.accountId}`)
    url.searchParams.set('pageSize', String(PAGE_SIZE))
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await getPage({ ...options, url })
    for (const property of parsePropertyResources(response.body, options.account)) {
      if (!properties.has(property.propertyId)) properties.set(property.propertyId, property)
    }
    const body = response.body as PropertiesResponse | null
    const next = body && typeof body.nextPageToken === 'string' ? body.nextPageToken : ''
    if (!next) break
    pageToken = next
    if (page === MAX_PAGES - 1) throw new Error('GOOGLE_ANALYTICS_DISCOVERY_TOO_LARGE')
  }
  return [...properties.values()]
}

/** Lists GA4 properties visible to the OAuth user without allowing caller-controlled egress. */
export async function listGoogleAnalyticsProperties(options: {
  accessToken: string
  policy: EgressPolicy
  transport?: GoogleAnalyticsTransport
}): Promise<GoogleAnalyticsProperty[]> {
  const transport = options.transport ?? safeGetJson
  const found = new Map<string, GoogleAnalyticsProperty>()
  const accounts = new Map<string, AccountDescriptor>()
  const summaryPropertyAccounts = new Set<string>()
  let pageToken: string | null = null

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(ACCOUNT_SUMMARIES_URL)
    url.searchParams.set('pageSize', String(PAGE_SIZE))
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await getPage({
      transport,
      url,
      accessToken: options.accessToken,
      policy: options.policy,
    })
    const parsed = parseSummaryPage(response.body)
    for (const account of parsed.accounts) {
      if (!accounts.has(account.accountId)) accounts.set(account.accountId, account)
    }
    for (const property of parsed.properties) {
      summaryPropertyAccounts.add(property.accountId)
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

  // accountSummaries is normally sufficient, but Google also exposes the canonical accounts.list
  // + properties.list path. Fall back only for accounts whose summary exposed no valid properties,
  // so one healthy account cannot hide another account affected by an upstream summary quirk.
  if (accounts.size === 0) {
    for (const account of await listAccessibleAccounts({
      transport,
      accessToken: options.accessToken,
      policy: options.policy,
    })) {
      if (!accounts.has(account.accountId)) accounts.set(account.accountId, account)
    }
  }
  const fallbackAccounts = [...accounts.values()].filter(
    (account) => !summaryPropertyAccounts.has(account.accountId),
  )
  if (fallbackAccounts.length > MAX_FALLBACK_ACCOUNTS)
    throw new Error('GOOGLE_ANALYTICS_DISCOVERY_TOO_LARGE')
  for (const account of fallbackAccounts) {
    for (const property of await listPropertiesForAccount({
      transport,
      accessToken: options.accessToken,
      policy: options.policy,
      account,
    })) {
      if (!found.has(property.propertyId)) found.set(property.propertyId, property)
    }
  }

  return [...found.values()].sort(
    (a, b) =>
      a.accountName.localeCompare(b.accountName) || a.propertyName.localeCompare(b.propertyName),
  )
}
