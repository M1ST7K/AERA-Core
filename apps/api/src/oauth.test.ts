import { FakeAmo } from '@aera/connector-amocrm/testing'
import { MERCHANT_OAUTH_TEST_CASE } from '@aera/connector-presets/merchant-oauth-fixture'
import type { JsonResponse, SafeRequest } from '@aera/connector-rest'
import type {
  ApiErrorDto,
  AuthSessionDto,
  OAuthCompletedDto,
  ConnectionHealthDto,
  IntegrationProvidersDto,
  SmartConnectAttemptCreatedDto,
  SmartConnectPlanDto,
  OAuthProvidersDto,
  OAuthStartDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import type {
  GoogleAnalyticsDiscoveryDto,
  GoogleAnalyticsSelectedDto,
} from '@aera/contracts/google-analytics'
import { describe, expect, it } from 'vitest'
import { MemoryAuthStore } from '@aera/auth'
import { MemoryProfileDirectory } from './team'
import { TeamMemoryTenantStore } from './team-memory-store'
import { enqueueSyncJob } from '@aera/ingestion'
import { bootstrapDemoApi } from './bootstrap'
import { loadApiConfig } from './config'
import {
  GOOGLE_ANALYTICS_SELECTION_TTL_MS,
  OAUTH_STATE_TTL_MS,
  PendingGoogleAnalyticsSelections,
  parseBitrixPortal,
  signOAuthState,
  verifyOAuthState,
  type OAuthRuntimeConfig,
} from './oauth'
import { createApp } from './app'
import { oauthPkceChallenge } from './oauth-generic'

const START = 1_790_000_000
let clock = START * 1000
const now = () => new Date(clock)
const SECRET = 's'.repeat(40)
const OAUTH: OAuthRuntimeConfig = {
  stateSecret: SECRET,
  clients: {
    amocrm: {
      clientId: 'amo-client',
      clientSecret: 'amo-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/amocrm',
    },
    kommo: {
      clientId: 'kommo-client',
      clientSecret: 'kommo-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/kommo',
    },
    bitrix24: {
      clientId: 'bx-client',
      clientSecret: 'bx-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/bitrix24',
      tokenUrl: 'https://oauth.bitrix24.tech/oauth/token/',
      tokenRequest: 'query',
    },
    yandex_metrica: {
      clientId: 'ym-client',
      clientSecret: 'ym-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/yandex_metrica',
      tokenUrl: 'https://oauth.yandex.ru/token',
      tokenRequest: 'form',
    },
    'yandex-direct': {
      clientId: 'ya-client',
      clientSecret: 'ya-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/yandex-direct',
      tokenUrl: 'https://oauth.yandex.ru/token',
      tokenRequest: 'form',
    },
    'google-ads': {
      clientId: 'g-client',
      clientSecret: 'g-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/google-ads',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      tokenRequest: 'form',
      headers: { 'developer-token': 'dev-token' },
    },
    pipedrive: {
      clientId: 'pd-client',
      clientSecret: 'pd-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/pipedrive',
      tokenUrl: 'https://oauth.pipedrive.com/oauth/token',
      tokenRequest: 'form',
      clientAuth: 'basic',
    },
    'meta-ads': {
      clientId: 'fb-client',
      clientSecret: 'fb-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/meta-ads',
      tokenUrl: 'https://graph.facebook.com/v25.0/oauth/access_token',
      tokenRequest: 'query',
    },
    ecwid: {
      clientId: 'ec-client',
      clientSecret: 'ec-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/ecwid',
      tokenUrl: 'https://my.ecwid.com/api/oauth/token',
      tokenRequest: 'form',
    },
    [MERCHANT_OAUTH_TEST_CASE.id]: MERCHANT_OAUTH_TEST_CASE.client,
    airtable: {
      clientId: 'air-client',
      clientSecret: 'air-test-only',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/airtable',
      tokenUrl: 'https://airtable.com/oauth2/v1/token',
      tokenRequest: 'form',
      clientAuth: 'basic',
    },
    intercom: {
      clientId: 'ic-client',
      clientSecret: 'ic-fixture-secret',
      redirectUri: 'https://aera-platform.ru/api/connect/callback/intercom',
      tokenUrl: 'https://api.intercom.io/auth/eagle/token',
      tokenRequest: 'form',
    },
    'google-analytics': {
      clientId: 'ga-client',
      clientSecret: 'ga-secret',
      redirectUri: 'https://api.aera-platform.ru/v1/oauth/callback/google-analytics',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      tokenRequest: 'form',
    },
  },
}

/** Yandex ID / Google token servers and report APIs (docs shapes); no network. */
/** Synthetic two-base, five-table Airtable consent fixture. Mirrors the observed shapes,
 * never actual customer record contents or credentials. */
const airtableForceRead403 = { enabled: false }
const airtableDeniedTable = { id: null as string | null }
const airtableTokenRotated = { enabled: false }
const AIRTABLE_FIVE_TABLES = [
  {
    baseId: 'app11111111111111',
    tableId: 'tbl11111111111111',
    labelFieldId: 'fld11111111111111',
    name: 'Личные задачи',
    label: 'Задача',
    entity: 'external_task',
  },
  {
    baseId: 'app22222222222222',
    tableId: 'tbl22222222222222',
    labelFieldId: 'fld22222222222222',
    name: 'Встречи',
    label: 'Название',
    entity: 'booking',
  },
  {
    baseId: 'app22222222222222',
    tableId: 'tbl33333333333333',
    labelFieldId: 'fld33333333333333',
    name: 'Клиенты',
    label: 'Клиент',
    entity: 'customer',
  },
  {
    baseId: 'app22222222222222',
    tableId: 'tbl44444444444444',
    labelFieldId: 'fld44444444444444',
    name: 'Задачи',
    label: 'Задача',
    entity: 'external_task',
  },
  {
    baseId: 'app22222222222222',
    tableId: 'tbl55555555555555',
    labelFieldId: 'fld55555555555555',
    name: 'Продукты',
    label: 'Продукт',
    entity: 'product_or_service',
  },
] as const

const adsRequests: SafeRequest[] = []
function ads(request: SafeRequest): JsonResponse | null {
  const reply = (status: number, body: unknown): JsonResponse => ({
    status,
    headers: {},
    body,
    bytes: 0,
    durationMs: 1,
  })
  const fixtureResult = MERCHANT_OAUTH_TEST_CASE.transport(request)
  if (fixtureResult) {
    adsRequests.push(request)
    return fixtureResult
  }
  const host = request.url.host
  if (
    ![
      'oauth.yandex.ru',
      'api-metrika.yandex.net',
      'api.direct.yandex.com',
      'oauth2.googleapis.com',
      'googleads.googleapis.com',
      'oauth.pipedrive.com',
      'acme.pipedrive.com',
      'analyticsadmin.googleapis.com',
      'analyticsdata.googleapis.com',
      'my.ecwid.com',
      'app.ecwid.com',
      'graph.facebook.com',
      'airtable.com',
      'api.airtable.com',
      'api.intercom.io',
      'api.eu.intercom.io',
      'api.au.intercom.io',
    ].includes(host)
  )
    return null
  adsRequests.push(request)
  if (host === 'oauth.yandex.ru' && request.url.pathname === '/token') {
    const form = new URLSearchParams(request.body)
    if (form.get('code') === 'metrica-code') {
      return reply(200, {
        access_token: 'metrica-access',
        refresh_token: 'metrica-refresh',
        token_type: 'bearer',
        expires_in: 3600,
        scope: 'metrika:read',
      })
    }
  }
  if (host === 'api-metrika.yandex.net') {
    if (request.url.pathname === '/management/v1/counters') {
      if (request.headers['authorization'] !== 'OAuth metrica-access')
        return reply(401, { errors: [] })
      return reply(200, {
        rows: 2,
        counters: [
          { id: 123456, name: 'Primary site', site: 'site.example' },
          { id: 654321, name: 'Second site', site: 'other.example' },
        ],
      })
    }
    return reply(200, { data: [] })
  }
  if (host === 'airtable.com') {
    const form = new URLSearchParams(request.body)
    const basic = `Basic ${Buffer.from('air-client:air-test-only').toString('base64')}`
    if (
      request.url.pathname !== '/oauth2/v1/token' ||
      request.method !== 'POST' ||
      request.headers['authorization'] !== basic ||
      form.has('client_secret') ||
      form.has('client_id')
    )
      return reply(401, { error: 'invalid_client' })
    if (
      form.get('grant_type') === 'authorization_code' &&
      ['air-code', 'air-five-code', 'air-five-regrant'].includes(form.get('code') ?? '')
    ) {
      const fiveTables =
        form.get('code') === 'air-five-code' || form.get('code') === 'air-five-regrant'
      const regrant = form.get('code') === 'air-five-regrant'
      if (!form.get('code_verifier')) return reply(400, { error: 'invalid_request' })
      return reply(200, {
        access_token: regrant
          ? 'air-five-access-new'
          : fiveTables
            ? 'air-five-access'
            : 'air-access',
        refresh_token: regrant ? 'air-refresh-new' : 'air-refresh-1',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'data.records:read schema.bases:read',
      })
    }
    if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'air-refresh-1')
      return reply(200, {
        access_token: 'air-access-2',
        refresh_token: 'air-refresh-2',
        token_type: 'Bearer',
        expires_in: 3600,
      })
    return reply(400, { error: 'invalid_grant' })
  }
  if (host === 'api.airtable.com') {
    if (
      airtableTokenRotated.enabled &&
      request.headers['authorization'] === 'Bearer air-five-access'
    )
      return reply(401, { error: 'old_token_revoked' })
    if (
      request.headers['authorization'] === 'Bearer air-five-access' ||
      request.headers['authorization'] === 'Bearer air-five-access-new'
    ) {
      if (request.url.pathname === '/v0/meta/bases')
        return reply(200, {
          bases: [
            { id: 'app11111111111111', name: 'Личное' },
            { id: 'app22222222222222', name: 'Рабочие встречи' },
          ],
        })
      for (const [baseId] of new Map(AIRTABLE_FIVE_TABLES.map((table) => [table.baseId, true]))) {
        if (request.url.pathname === `/v0/meta/bases/${baseId}/tables`)
          return reply(200, {
            tables: AIRTABLE_FIVE_TABLES.filter((table) => table.baseId === baseId).map(
              (table) => ({
                id: table.tableId,
                name: table.name,
                primaryFieldId: table.labelFieldId,
                fields: [{ id: table.labelFieldId, name: table.label, type: 'singleLineText' }],
              }),
            ),
          })
      }
      const table = AIRTABLE_FIVE_TABLES.find(
        (item) => request.url.pathname === `/v0/${item.baseId}/${item.tableId}`,
      )
      if (table) {
        if (airtableForceRead403.enabled || airtableDeniedTable.id === table.tableId)
          return reply(403, { error: 'permission_denied' })
        const index = AIRTABLE_FIVE_TABLES.indexOf(table)
        return reply(200, {
          records: [
            {
              id: `rec${'0'.repeat(13)}${index + 1}`,
              createdTime: now().toISOString(),
              fields: { [table.labelFieldId]: `Synthetic row ${index + 1}` },
            },
          ],
        })
      }
      return reply(404, { error: 'not_found' })
    }
    if (
      request.headers['authorization'] !== 'Bearer air-access' &&
      request.headers['authorization'] !== 'Bearer air-access-2'
    )
      return reply(401, { error: 'unauthorized' })
    if (request.url.pathname === '/v0/meta/bases')
      return reply(200, { bases: [{ id: 'app12345678901234', name: 'Sales workspace' }] })
    if (request.url.pathname === '/v0/meta/bases/app12345678901234/tables')
      return reply(200, {
        tables: [
          { id: 'tbl12345678901234', name: 'Orders' },
          { id: 'tbl98765432109876', name: 'Contacts' },
        ],
      })
    return reply(200, { records: [] })
  }
  if (host === 'api.intercom.io' && request.url.pathname === '/auth/eagle/token') {
    const form = new URLSearchParams(request.body)
    const code = form.get('code')
    if (
      request.method !== 'POST' ||
      request.contentType !== 'form' ||
      form.get('client_id') !== 'ic-client' ||
      form.get('client_secret') !== 'ic-fixture-secret' ||
      form.has('grant_type') ||
      form.has('redirect_uri') ||
      !['ic-eu', 'ic-foreign', 'ic-us'].includes(code ?? '')
    )
      return reply(401, { error: 'invalid_code' })
    const token = code === 'ic-foreign' ? 'ic-foreign-token' : code === 'ic-us' ? 'ic-us-token' : 'ic-eu-token'
    return reply(200, { token_type: 'Bearer', token, access_token: token })
  }
  if (['api.intercom.io', 'api.eu.intercom.io', 'api.au.intercom.io'].includes(host)) {
    const access = request.headers['authorization']
    if (!['Bearer ic-eu-token', 'Bearer ic-foreign-token', 'Bearer ic-us-token'].includes(access ?? ''))
      return reply(401, { error: 'unauthorized' })
    if (request.url.pathname === '/me')
      return reply(200, {
        type: 'admin',
        id: 'admin_123',
        app: {
          type: 'app',
          id_code: access === 'Bearer ic-foreign-token' ? 'workspace_foreign' : 'workspace_primary',
          region: access === 'Bearer ic-us-token' ? 'US' : 'EU',
        },
      })
    if (request.url.pathname === '/contacts')
      return reply(200, {
        data: [{ id: 'ic-contact-1', role: 'user', name: 'Synthetic Contact', created_at: 1_790_000_000, updated_at: 1_790_000_000 }],
        pages: { next: null },
      })
    return reply(404, { error: 'not_found' })
  }
  if (host === 'oauth.pipedrive.com') {
    // Pipedrive wants HTTP Basic client authentication; the secret never travels in the body.
    const basic = `Basic ${Buffer.from('pd-client:pd-secret').toString('base64')}`
    const form = new URLSearchParams(request.body)
    if (
      request.headers['authorization'] !== basic ||
      form.has('client_secret') ||
      form.get('code') !== 'pd-code'
    )
      return reply(401, { error: 'invalid_client' })
    return reply(200, {
      access_token: 'pd-access',
      refresh_token: 'pd-refresh',
      expires_in: 3600,
      api_domain: 'https://acme.pipedrive.com',
    })
  }
  if (host === 'my.ecwid.com') {
    // Ecwid answers with a non-expiring token and the store it opens.
    const form = new URLSearchParams(request.body)
    if (
      request.url.pathname !== '/api/oauth/token/1003' ||
      form.get('code') !== 'ec-code' ||
      form.get('client_secret') !== 'ec-secret'
    )
      return reply(400, { error: 'invalid_grant' })
    return reply(200, {
      access_token: 'ec-access',
      token_type: 'bearer',
      scope: 'read_store_profile read_orders read_customers',
      store_id: 1003,
    })
  }
  if (host === 'graph.facebook.com' && request.url.pathname === '/v25.0/oauth/access_token') {
    // Code → short-lived token, then fb_exchange_token → ~60-day token; never a refresh token.
    const q = request.url.searchParams
    if (q.get('client_id') !== 'fb-client' || q.get('client_secret') !== 'fb-secret')
      return reply(400, { error: { type: 'OAuthException' } })
    if (q.get('grant_type') === 'fb_exchange_token' && q.get('fb_exchange_token') === 'fb-short')
      return reply(200, { access_token: 'fb-long', token_type: 'bearer', expires_in: 5_183_944 })
    if (q.get('code') === 'fb-code' && !q.has('grant_type'))
      return reply(200, { access_token: 'fb-short', token_type: 'bearer', expires_in: 5_400 })
    return reply(400, { error: { type: 'OAuthException' } })
  }
  if (host === 'graph.facebook.com') {
    if (request.url.searchParams.get('access_token') !== 'fb-long') return reply(401, null)
    return reply(200, { data: [], paging: {} })
  }
  if (host === 'app.ecwid.com') {
    if (request.headers['authorization'] !== 'Bearer ec-access') return reply(401, null)
    return reply(200, { total: 0, count: 0, offset: 0, limit: 100, items: [] })
  }
  if (host === 'acme.pipedrive.com') {
    if (request.headers['authorization'] !== 'Bearer pd-access') return reply(401, null)
    if (request.url.pathname === '/api/v1/users/me')
      return reply(200, { success: true, data: { company_id: 12345, company_domain: 'acme' } })
    return reply(200, { success: true, data: [], additional_data: { next_cursor: null } })
  }
  if (host === 'oauth.yandex.ru') {
    const form = new URLSearchParams(request.body)
    if (request.method !== 'POST' || form.get('code') !== 'ya-code')
      return reply(400, { error: 'invalid_grant' })
    return reply(200, {
      access_token: 'ya-access',
      refresh_token: 'ya-refresh',
      expires_in: 3600,
      token_type: 'bearer',
    })
  }
  if (host === 'oauth2.googleapis.com') {
    const form = new URLSearchParams(request.body)
    if (request.method !== 'POST') return reply(400, { error: 'invalid_grant' })
    const code = form.get('code')
    const prefix = code === 'g-code' ? 'g' : code === 'ga-code' ? 'ga' : null
    if (!prefix) return reply(400, { error: 'invalid_grant' })
    return reply(200, {
      access_token: `${prefix}-access`,
      refresh_token: `${prefix}-refresh`,
      expires_in: 3600,
      token_type: 'bearer',
    })
  }
  if (host === 'api.direct.yandex.com') {
    if (request.headers['authorization'] !== 'Bearer ya-access') return reply(401, null)
    // #434 requires an authenticated advertiser ClientId before creating a source.
    // This is a separate JSON endpoint; the reports endpoint below returns TSV.
    if (request.url.pathname === '/json/v501/clients') {
      if (request.method !== 'POST') return reply(405, null)
      const payload = JSON.parse(request.body ?? '{}') as {
        method?: string
        params?: { FieldNames?: string[] }
      }
      if (payload.method !== 'get' || payload.params?.FieldNames?.join(',') !== 'ClientId')
        return reply(400, { error: 'invalid_request' })
      const login = request.headers['Client-Login']
      const ids: Record<string, number> = { 'shop-one': 300000001, 'shop-two': 300000002 }
      return reply(200, { result: { Clients: [{ ClientId: login ? ids[login] : 219876543 }] } })
    }
    if (request.url.pathname === '/json/v5/agencyclients') {
      return reply(200, {
        result: {
          Clients: [
            { Login: 'shop-two', ClientInfo: 'ООО Вторая', ClientId: 300000002 },
            { Login: 'Shop-One', ClientInfo: 'ООО Первая', ClientId: 300000001 },
          ],
        },
      })
    }
    if (request.url.pathname !== '/json/v501/reports') return reply(404, null)
    const day = new Date(clock - 86_400_000).toISOString().slice(0, 10)
    return reply(
      200,
      `Date\tCampaignId\tCampaignName\tImpressions\tClicks\tCost\n${day}\t10002\tПоиск\t120\t6\t90.20\n`,
    )
  }
  if (host === 'analyticsadmin.googleapis.com') {
    if (request.headers['authorization'] !== 'Bearer ga-access') return reply(401, null)
    return reply(200, {
      accountSummaries: [
        {
          account: 'accounts/10',
          displayName: 'AERA Test Account',
          propertySummaries: [
            {
              property: 'properties/111',
              displayName: 'AERA Website',
              propertyType: 'PROPERTY_TYPE_ORDINARY',
            },
            { property: 'properties/222', displayName: 'AERA App' },
          ],
        },
      ],
    })
  }
  if (host === 'analyticsdata.googleapis.com') {
    if (request.headers['authorization'] !== 'Bearer ga-access') return reply(401, null)
    if (request.url.pathname !== '/v1beta/properties/111:runReport') return reply(404, null)
    const report = JSON.parse(request.body ?? '{}') as { metrics?: Array<{ name: string }> }
    if (report.metrics?.[0]?.name === 'sessions')
      return reply(200, {
        rows: [
          {
            dimensionValues: [
              '20261012',
              'google',
              'cpc',
              'google / cpc',
              '42',
              'Autumn',
              '/pricing',
            ].map((value) => ({ value })),
            metricValues: ['100', '80', '60', '200', '10', '5', '1', '2500.50'].map((value) => ({
              value,
            })),
          },
        ],
        rowCount: 1,
      })
    return reply(200, {
      rows: [
        {
          dimensionValues: [{ value: 'txn-1' }, { value: '20261012' }],
          metricValues: [{ value: '2500.50' }],
        },
      ],
      rowCount: 1,
    })
  }
  if (request.headers['authorization'] !== 'Bearer g-access') return reply(401, null)
  return reply(200, { results: [], fieldMask: 'segments.date' })
}

const amo = new FakeAmo(START)
amo.addLead({ price: 50_000 })

/** Bitrix24 authorization server and portal REST (docs shapes); no network. */
const bitrixRequests: URL[] = []
async function bitrix(request: SafeRequest): Promise<JsonResponse> {
  const other = ads(request)
  if (other) return other
  bitrixRequests.push(request.url)
  const reply = (status: number, body: unknown): JsonResponse => ({
    status,
    headers: {},
    body,
    bytes: 0,
    durationMs: 1,
  })
  const q = request.url.searchParams
  if (request.url.host === 'oauth.bitrix24.tech') {
    const authorizationCode = q.get('code')
    if (
      q.get('client_secret') !== 'bx-secret' ||
      (authorizationCode !== 'bx-code' && authorizationCode !== 'bx-code-foreign')
    )
      return reply(400, { error: 'invalid_grant' })
    return reply(200, {
      access_token: 'bx-access',
      refresh_token: 'bx-refresh',
      expires_in: 3600,
      // Bitrix24 returns the AUTH issuer as domain, never the tenant host.
      domain: 'oauth.bitrix24.tech',
      server_endpoint: 'https://oauth.bitrix24.tech/rest/',
      client_endpoint:
        authorizationCode === 'bx-code-foreign'
          ? 'https://other.bitrix24.ru/rest/'
          : 'https://acme.bitrix24.ru/rest/',
      member_id: 'a223c6b3710f85df22e9377d6c4f7553',
      scope: 'crm,user',
      status: 'F',
    })
  }
  if (request.url.host !== 'acme.bitrix24.ru' || q.get('auth') !== 'bx-access')
    return reply(401, { error: 'expired_token' })
  if (request.url.pathname === '/rest/crm.settings.mode.get.json') return reply(200, { result: 1 })
  const at = '2026-09-01T10:00:00+03:00'
  const rows: Record<string, unknown[]> = {
    '/rest/crm.deal.list.json': [
      {
        ID: '11',
        STAGE_ID: 'WON',
        OPPORTUNITY: '15000.00',
        CURRENCY_ID: 'RUB',
        CONTACT_ID: '7',
        LEAD_ID: '3',
        DATE_CREATE: at,
        DATE_MODIFY: at,
      },
    ],
    '/rest/crm.lead.list.json': [
      { ID: '3', STATUS_ID: 'CONVERTED', CONTACT_ID: '7', DATE_CREATE: at, DATE_MODIFY: at },
    ],
    '/rest/crm.contact.list.json': [{ ID: '7', NAME: 'Иван', DATE_CREATE: at, DATE_MODIFY: at }],
  }
  return reply(200, { result: rows[request.url.pathname] ?? [], total: 1 })
}

/** Test-only store with five business slots; production entitlement enforcement is unchanged. */
class FiveSourceTestStore extends TeamMemoryTenantStore {
  override async createOwnedWorkspace(
    workspace: Parameters<TeamMemoryTenantStore['createOwnedWorkspace']>[0],
    ownerUserId: string,
  ) {
    return super.createOwnedWorkspace(
      {
        ...workspace,
        entitlements: { ...workspace.entitlements, maxBusinessConnections: 5 },
      },
      ownerUserId,
    )
  }
}

async function setup(oauth?: OAuthRuntimeConfig, fiveSourceWorkspace = false) {
  const verification = new Map<string, string>()
  const authStore = fiveSourceWorkspace ? new MemoryAuthStore() : undefined
  const profiles = authStore ? new MemoryProfileDirectory(authStore) : undefined
  const store = profiles ? new FiveSourceTestStore(profiles) : undefined
  const api = await bootstrapDemoApi({
    ...(authStore && profiles && store ? { authStore, profiles, store } : {}),
    now,
    amoTransport: amo.transport,
    restTransport: bitrix,
    ...(oauth ? { oauth } : {}),
    verificationMailer: {
      sendVerification: async (input) => {
        verification.set(input.email, input.token)
      },
    },
  })
  const user = async (email: string) => {
    const reg = await api.app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'long enough password', displayName: 'Owner' }),
    })
    if (reg.status !== 201) throw new Error('Synthetic OAuth test registration failed')
    const verified = await api.app.request('/v1/auth/email-verification/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: verification.get(email) }),
    })
    if (verified.status !== 200) throw new Error('Synthetic OAuth test verification failed')
    // Registration sessions are revoked by email verification; use a newly authenticated
    // session, just as the real website does. Never weaken that security property.
    const login = await api.app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'long enough password' }),
    })
    if (login.status !== 200) throw new Error('Synthetic OAuth test login failed')
    return ((await login.json()) as AuthSessionDto).accessToken
  }
  const call = async <T>(token: string, method: string, path: string, body?: unknown) => {
    const res = await api.app.request(`/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T, text }
  }
  const owner = await user(`owner-${Math.random()}@oauth.example`)
  const ws = await call<WorkspaceSummaryDto>(owner, 'POST', '/workspaces', {
    name: 'OAuth Co',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    expectedBusinessSources: 2,
  })
  return { api, user, call, owner, workspaceId: ws.body.id }
}

const stateOf = (authorizeUrl: string) => new URL(authorizeUrl).searchParams.get('state')!

describe('oauth state', () => {
  const base = { v: 1 as const, p: 'amocrm' as const, w: 'ws_1', u: 'u_1', n: 'nonce-1' }

  it('round-trips a signed state until it expires', () => {
    const at = new Date(START * 1000)
    const token = signOAuthState({ ...base, exp: at.getTime() + OAUTH_STATE_TTL_MS }, SECRET)
    expect(verifyOAuthState(token, SECRET, at)).toMatchObject(base)
    expect(() =>
      verifyOAuthState(token, SECRET, new Date(at.getTime() + OAUTH_STATE_TTL_MS)),
    ).toThrow(expect.objectContaining({ code: 'OAUTH_STATE_EXPIRED' }))
  })

  it('rejects a tampered payload, a foreign key and garbage', () => {
    const exp = START * 1000 + 60_000
    const token = signOAuthState({ ...base, exp }, SECRET)
    const [, sig] = token.split('.')
    const forged = `${Buffer.from(JSON.stringify({ ...base, u: 'attacker', exp })).toString('base64url')}.${sig}`
    const at = new Date(START * 1000)
    for (const bad of [forged, signOAuthState({ ...base, exp }, 'x'.repeat(40)), 'abc', 'a.b.c'])
      expect(() => verifyOAuthState(bad, SECRET, at)).toThrow(
        expect.objectContaining({ code: 'OAUTH_STATE_INVALID' }),
      )
  })

  it('keeps GA4 pending selections short-lived, user-bound, property-bound and single-use', () => {
    const pending = new PendingGoogleAnalyticsSelections()
    const at = new Date(START * 1000)
    const created = pending.create(
      {
        workspaceId: 'ws_1',
        userId: 'owner',
        grantedScopes: ['https://www.googleapis.com/auth/analytics.readonly'],
        values: { currency: 'RUB' },
        credentials: {
          accessToken: 'secret-access',
          refreshToken: 'secret-refresh',
          expiresAt: 'x',
        },
        properties: [
          {
            accountId: '10',
            accountName: 'Account',
            propertyId: '111',
            propertyName: 'Website',
            propertyType: null,
          },
        ],
      },
      at,
    )
    expect(created.selectionId).not.toMatch(/secret/)
    expect(Date.parse(created.expiresAt) - at.getTime()).toBe(GOOGLE_ANALYTICS_SELECTION_TTL_MS)
    expect(pending.peek(created.selectionId, 'stranger', at)).toBeNull()
    expect(pending.consume(created.selectionId, 'owner', '222', at)).toBeNull()
    expect(pending.consume(created.selectionId, 'owner', '111', at)?.workspaceId).toBe('ws_1')
    expect(pending.consume(created.selectionId, 'owner', '111', at)).toBeNull()

    const expiring = pending.create(
      {
        workspaceId: 'ws_1',
        userId: 'owner',
        grantedScopes: ['https://www.googleapis.com/auth/analytics.readonly'],
        values: {},
        credentials: { accessToken: 'a', refreshToken: 'r', expiresAt: 'x' },
        properties: [
          {
            accountId: '10',
            accountName: 'Account',
            propertyId: '111',
            propertyName: 'Website',
            propertyType: null,
          },
        ],
      },
      at,
    )
    expect(
      pending.peek(
        expiring.selectionId,
        'owner',
        new Date(at.getTime() + GOOGLE_ANALYTICS_SELECTION_TTL_MS),
      ),
    ).toBeNull()
  })

  it('accepts only cloud Bitrix24 portal names', () => {
    expect(parseBitrixPortal('https://ACME.bitrix24.ru/')).toBe('acme.bitrix24.ru')
    expect(parseBitrixPortal('acme.bitrix24.com.br')).toBe('acme.bitrix24.com.br')
    for (const bad of [
      'acme.bitrix24.ru.evil.com',
      'evil.com',
      'acme.bitrix24.ru:444',
      'acme.bitrix24.ru/rest',
      'a.b.bitrix24.ru',
      '10.0.0.1',
      null,
    ])
      expect(parseBitrixPortal(bad)).toBeNull()
  })
})

describe('api: oauth connect without configuration', () => {
  it('reports both providers as not configured and refuses to start', async () => {
    const { call, owner, workspaceId } = await setup()
    const providers = await call<OAuthProvidersDto>(owner, 'GET', '/oauth/providers')
    expect(providers.body.providers.map((p) => [p.id, p.configured, p.needsPortal])).toEqual([
      ['amocrm', false, false],
      ['kommo', false, false],
      ['bitrix24', false, true],
      ['drchrono', false, false],
      ['yandex-direct', false, false],
      ['vk-ads', false, false],
      ['google-ads', false, false],
      ['google-analytics', false, false],
      ['yandex_metrica', false, false],
      ['hubspot', false, false],
      ['pipedrive', false, false],
      ['zendesk_sell', false, false],
      ['keap', false, false],
      ['ecwid', false, false],
      ['airtable', false, false],
      [MERCHANT_OAUTH_TEST_CASE.id, false, false],
      ['planfix', false, false],
      ['intercom', false, false],
      ['meta-ads', false, false],
      ['woocommerce', false, false],
    ])
    const start = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/amocrm/start`,
      {},
    )
    expect(start.status).toBe(409)
    expect(start.body.error.code).toBe('OAUTH_NOT_CONFIGURED')
  })
})

describe('api: oauth connect', () => {
  it('lists configured providers and requires a session', async () => {
    const { api, call, owner } = await setup(OAUTH)
    const res = await call<OAuthProvidersDto>(owner, 'GET', '/oauth/providers')
    expect(res.body.providers.map((p) => p.configured)).toEqual([
      true,
      true,
      true,
      false, // drchrono: no client in this fixture
      true,
      false,
      true,
      true,
      true, // Metrica configured for consent-first counter discovery
      false,
      true,
      false,
      false,
      true,
      true,
      true,
      false, // Planfix has no client in this synthetic OAuth fixture
      true, // Intercom configured only for the synthetic fixture; manifest still blocks public one-click
      true, // Meta Ads client is configured in this synthetic fixture
      false,
    ])
    expect((await api.app.request('/v1/oauth/providers')).status).toBe(401)
  })

  it('plans Smart Connect from the manifest, not from a configured client alone', async () => {
    const { api, call, owner } = await setup(OAUTH)
    const res = await call<IntegrationProvidersDto>(owner, 'GET', '/integration-providers')
    const byId = new Map(res.body.providers.map((p) => [p.id, p]))
    // amoCRM: client configured and the app is in production phase -> one click, write disclosed.
    expect(byId.get('amocrm')).toMatchObject({ action: 'connect', writeAccess: true })
    // Bitrix24: a client is configured but the Market app is not approved -> webhook key.
    expect(byId.get('bitrix24')).toMatchObject({
      action: 'api_key',
      delegatedUnavailable: 'APP_NOT_APPROVED',
    })
    // Owner-confirmed Airtable and Shopify apps are ready for their first real consent.
    // This is not proof of a customer grant: API keys remain a fallback in the manifest.
    for (const provider of ['airtable', 'shopify']) {
      expect(byId.get(provider)).toMatchObject({
        action: 'connect',
        method: 'oauth',
        writeAccess: false,
      })
    }
    expect(res.body.providers.length).toBeGreaterThan(70)
    expect(JSON.stringify(res.body)).not.toMatch(/secret|client_secret/i)
    expect((await api.app.request('/v1/integration-providers')).status).toBe(401)
  })

  it('tracks a Smart Connect attempt through amoCRM consent, health and pause', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const ws = `/workspaces/${workspaceId}`
    const plan = await call<SmartConnectPlanDto>(owner, 'POST', `${ws}/smart-connect/plan`, {
      providerId: 'amocrm',
    })
    expect(plan.body).toMatchObject({ action: 'connect', consent: { writeAccess: true } })
    const create = (key: string) =>
      call<SmartConnectAttemptCreatedDto>(owner, 'POST', `${ws}/smart-connect/attempts`, {
        providerId: 'amocrm',
        idempotencyKey: key,
      })
    const first = await create('click-1')
    expect(first.status).toBe(201)
    expect(first.body.attempt.state).toBe('WAITING_PROVIDER_AUTH')
    // A double click or a retried request returns the same attempt, never a second one.
    const again = await create('click-1')
    expect(again.status).toBe(200)
    expect(again.body.attempt.id).toBe(first.body.attempt.id)
    const attemptId = first.body.attempt.id

    const start = await call<OAuthStartDto>(owner, 'POST', `${ws}/sources/oauth/amocrm/start`, {
      attemptId,
    })
    expect(start.status).toBe(200)
    amo.codes.add('amo-attempt-code')
    const done = await call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/amocrm/complete', {
      code: 'amo-attempt-code',
      state: stateOf(start.body.authorizeUrl),
      nonce: start.body.nonce,
      referer: 'demo.amocrm.ru',
    })
    expect(done.status).toBe(201)
    const read = await call<{ attempt: { state: string; connectionId: string } }>(
      owner,
      'GET',
      `${ws}/smart-connect/attempts/${attemptId}`,
    )
    expect(read.body.attempt).toMatchObject({
      state: 'COMPLETED_AUTHORIZED',
      connectionId: done.body.source.id,
    })
    // A finished attempt cannot start another consent or be cancelled.
    const reuse = await call<ApiErrorDto>(owner, 'POST', `${ws}/sources/oauth/amocrm/start`, {
      attemptId,
    })
    expect(reuse.body.error.code).toBe('CONNECT_ATTEMPT_INVALID')
    const cancel = await call<ApiErrorDto>(
      owner,
      'POST',
      `${ws}/smart-connect/attempts/${attemptId}/cancel`,
      {},
    )
    expect(cancel.status).toBe(409)

    await api.syncIdle()
    const connectionId = done.body.source.id
    const health = await call<ConnectionHealthDto>(
      owner,
      'GET',
      `${ws}/connections/${connectionId}/health`,
    )
    expect(health.body.lifecycle).toBe('CONNECTED')
    const paused = await call<ConnectionHealthDto>(
      owner,
      'POST',
      `${ws}/connections/${connectionId}/pause`,
      {},
    )
    expect(paused.body).toMatchObject({ lifecycle: 'PAUSED', paused: true })
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    await expect(
      enqueueSyncJob(repo, {
        id: 'paused-job',
        connectionId,
        kind: 'incremental',
        at: now().toISOString(),
      }),
    ).rejects.toMatchObject({ code: 'CONNECTION_PAUSED' })
    const resumed = await call<ConnectionHealthDto>(
      owner,
      'POST',
      `${ws}/connections/${connectionId}/resume`,
      {},
    )
    expect(resumed.body).toMatchObject({ lifecycle: 'CONNECTED', paused: false })
    expect((await repo.listAudit()).map((e) => e.action)).toEqual(
      expect.arrayContaining(['connection_paused', 'connection_resumed']),
    )
  })

  it('keeps the live source when a reconnect attempt is cancelled', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const ws = `/workspaces/${workspaceId}`
    const created = await call<SmartConnectAttemptCreatedDto>(
      owner,
      'POST',
      `${ws}/smart-connect/attempts`,
      { providerId: 'bitrix24', idempotencyKey: 'b-1' },
    )
    // Bitrix24 has no approved Market app yet: the attempt waits for the webhook key.
    expect(created.body.attempt.state).toBe('WAITING_API_KEY')
    const cancelled = await call<{ attempt: { state: string } }>(
      owner,
      'POST',
      `${ws}/smart-connect/attempts/${created.body.attempt.id}/cancel`,
      {},
    )
    expect(cancelled.body.attempt.state).toBe('CANCELLED')
    const missing = await call<ApiErrorDto>(owner, 'POST', `${ws}/smart-connect/attempts`, {
      providerId: 'no-such-system',
      idempotencyKey: 'x',
    })
    expect(missing.status).toBe(404)
  })

  it('connects amoCRM in two steps, stores tokens only in the vault and is single-use', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/amocrm/start`,
      {},
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://www.amocrm.ru/oauth')
    expect(url.searchParams.get('client_id')).toBe('amo-client')
    expect(start.text).not.toContain('amo-secret')
    amo.codes.add('amo-code')
    const body = {
      code: 'amo-code',
      state: stateOf(start.body.authorizeUrl),
      nonce: start.body.nonce,
      referer: 'demo.amocrm.ru',
    }
    const done = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/amocrm/complete',
      body,
    )
    expect(done.status).toBe(201)
    expect(done.body.workspaceId).toBe(workspaceId)
    expect(done.body.source).toMatchObject({ providerKey: 'amocrm', displayName: 'Демо-аккаунт' })
    expect(done.text).not.toMatch(/refresh-|access_token|amo-secret/)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const stored = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: done.body.source.id,
    })
    expect(Object.keys(stored).sort()).toEqual(['accessToken', 'expiresAt', 'refreshToken'])
    await api.syncIdle()
    expect((await repo.listRecords()).some((r) => r.canonicalType === 'opportunity')).toBe(true)

    const replay = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/amocrm/complete', body)
    expect(replay.status).toBe(400)
    expect(replay.body.error.code).toBe('OAUTH_STATE_INVALID')
    const restarted = createApp({
      runtime: api.runtime,
      auth: api.auth,
      trackingSites: new Map(),
      corsOrigins: [],
      now,
      oauth: OAUTH,
      amoTransport: amo.transport,
      restTransport: bitrix,
    })
    const afterRestart = await restarted.request('/v1/sources/oauth/amocrm/complete', {
      method: 'POST',
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(afterRestart.status).toBe(400)
    expect(((await afterRestart.json()) as ApiErrorDto).error.code).toBe('OAUTH_STATE_INVALID')
  })

  it('connects a Kommo account with the Kommo application only', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const begin = async (provider: 'amocrm' | 'kommo') =>
      (
        await call<OAuthStartDto>(
          owner,
          'POST',
          `/workspaces/${workspaceId}/sources/oauth/${provider}/start`,
          {},
        )
      ).body
    const start = await begin('kommo')
    const url = new URL(start.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://www.kommo.com/oauth')
    expect(url.searchParams.get('client_id')).toBe('kommo-client')
    expect(JSON.stringify(start)).not.toContain('kommo-secret')

    // A Kommo code is never sent to an amoCRM host, nor an amoCRM code to Kommo.
    const wrongZone = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/kommo/complete', {
      code: 'kommo-code',
      state: stateOf(start.authorizeUrl),
      nonce: start.nonce,
      referer: 'demo.amocrm.ru',
    })
    expect(wrongZone.status).toBe(422)
    const amoStart = await begin('amocrm')
    const amoToKommo = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/amocrm/complete', {
      code: 'amo-code',
      state: stateOf(amoStart.authorizeUrl),
      nonce: amoStart.nonce,
      referer: 'demo.kommo.com',
    })
    expect(amoToKommo.status).toBe(422)

    const again = await begin('kommo')
    amo.codes.add('kommo-code')
    const done = await call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/kommo/complete', {
      code: 'kommo-code',
      state: stateOf(again.authorizeUrl),
      nonce: again.nonce,
      referer: 'demo.kommo.com',
    })
    expect(done.status).toBe(201)
    expect(done.body.source).toMatchObject({ providerKey: 'amocrm' })
    expect(amo.tokenRequests.at(-1)).toMatchObject({
      client_id: 'kommo-client',
      grant_type: 'authorization_code',
    })
  })

  it('rejects a foreign nonce, another user, a wrong provider and an SSRF referer', async () => {
    const { call, user, owner, workspaceId } = await setup(OAUTH)
    const start = async () =>
      (
        await call<OAuthStartDto>(
          owner,
          'POST',
          `/workspaces/${workspaceId}/sources/oauth/amocrm/start`,
          {},
        )
      ).body
    const s1 = await start()
    const base = { code: 'x', state: stateOf(s1.authorizeUrl), referer: 'demo.amocrm.ru' }
    const wrongNonce = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/amocrm/complete', {
      ...base,
      nonce: 'other',
    })
    expect(wrongNonce.body.error.code).toBe('OAUTH_STATE_INVALID')
    const stranger = await user(`stranger-${Math.random()}@oauth.example`)
    const otherUser = await call<ApiErrorDto>(stranger, 'POST', '/sources/oauth/amocrm/complete', {
      ...base,
      nonce: s1.nonce,
    })
    expect(otherUser.body.error.code).toBe('OAUTH_STATE_INVALID')
    const otherProvider = await call<ApiErrorDto>(
      owner,
      'POST',
      '/sources/oauth/bitrix24/complete',
      { ...base, nonce: s1.nonce, domain: 'acme.bitrix24.ru' },
    )
    expect(otherProvider.body.error.code).toBe('OAUTH_STATE_INVALID')
    const before = amo.requests.length
    const ssrf = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/amocrm/complete', {
      ...base,
      nonce: s1.nonce,
      referer: 'demo.amocrm.ru.evil.example',
    })
    expect(ssrf.status).toBe(422)
    expect(amo.requests.length).toBe(before)
  })

  it('reports an expired state and a refused code', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const s = (
      await call<OAuthStartDto>(
        owner,
        'POST',
        `/workspaces/${workspaceId}/sources/oauth/amocrm/start`,
        {},
      )
    ).body
    const body = { code: 'never-issued', state: stateOf(s.authorizeUrl), nonce: s.nonce }
    const refused = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/amocrm/complete', {
      ...body,
      referer: 'demo.amocrm.ru',
    })
    expect(refused.status).toBe(502)
    expect(refused.body.error.code).toBe('OAUTH_EXCHANGE_FAILED')
    const s2 = (
      await call<OAuthStartDto>(
        owner,
        'POST',
        `/workspaces/${workspaceId}/sources/oauth/amocrm/start`,
        {},
      )
    ).body
    clock += OAUTH_STATE_TTL_MS + 1
    try {
      const expired = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/amocrm/complete', {
        code: 'x',
        state: stateOf(s2.authorizeUrl),
        nonce: s2.nonce,
        referer: 'demo.amocrm.ru',
      })
      expect(expired.body.error.code).toBe('OAUTH_STATE_EXPIRED')
    } finally {
      clock -= OAUTH_STATE_TTL_MS + 1
    }
  })

  it('restricts draft Bitrix24 test login to the exact owner workspace and portal', async () => {
    const sandbox: OAuthRuntimeConfig = {
      ...OAUTH,
      bitrix24Sandbox: { portal: 'acme.bitrix24.ru', workspaceId: '' },
    }
    const { call, owner, user, workspaceId } = await setup(sandbox)
    sandbox.bitrix24Sandbox!.workspaceId = workspaceId
    const prefix = `/workspaces/${workspaceId}/sources/oauth/bitrix24/start`
    const plans = async (actor: string, query = '') =>
      call<IntegrationProvidersDto>(actor, 'GET', '/integration-providers' + query)
    const defaultPlan = await plans(owner)
    expect(defaultPlan.body.providers.find((p) => p.id === 'bitrix24')).toMatchObject({
      action: 'api_key', registration: 'APP_DRAFT_CREATED',
    })
    const allowed = await plans(owner, `?workspaceId=${workspaceId}`)
    expect(allowed.body.providers.find((p) => p.id === 'bitrix24')).toMatchObject({
      action: 'connect', method: 'oauth', testOnly: true, testPortal: 'acme.bitrix24.ru',
      registration: 'APP_DRAFT_CREATED',
    })
    const other = await user(`other-${Math.random()}@oauth.example`)
    const foreign = await plans(other, `?workspaceId=${workspaceId}`)
    expect(foreign.body.providers.find((p) => p.id === 'bitrix24')).toMatchObject({
      action: 'api_key',
    })
    expect(foreign.text).not.toContain('testPortal')
    const wrongPortal = await call<ApiErrorDto>(owner, 'POST', prefix, {
      portal: 'another.bitrix24.ru',
    })
    expect(wrongPortal.status).toBe(403)
    const good = await call<OAuthStartDto>(owner, 'POST', prefix, {
      portal: 'acme.bitrix24.ru',
    })
    expect(good.status).toBe(200)
    expect(new URL(good.body.authorizeUrl).host).toBe('acme.bitrix24.ru')
  })

  it('connects a Bitrix24 portal on the catalog template with the token in `auth`', async () => {
    const sandbox: OAuthRuntimeConfig = {
      ...OAUTH,
      bitrix24Sandbox: { portal: 'acme.bitrix24.ru', workspaceId: '' },
    }
    const { api, call, owner, workspaceId } = await setup(sandbox)
    sandbox.bitrix24Sandbox!.workspaceId = workspaceId
    const bad = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/bitrix24/start`,
      { portal: 'acme.bitrix24.ru.evil.com' },
    )
    expect(bad.status).toBe(422)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/bitrix24/start`,
      { portal: 'acme.bitrix24.ru' },
    )
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://acme.bitrix24.ru/oauth/authorize/')
    const body = {
      code: 'bx-code',
      state: stateOf(start.body.authorizeUrl),
      nonce: start.body.nonce,
    }
    const mismatch = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/bitrix24/complete', {
      ...body,
      domain: 'other.bitrix24.ru',
    })
    expect(mismatch.body.error.code).toBe('OAUTH_STATE_INVALID')

    const otherTenant = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/bitrix24/start`,
      { portal: 'acme.bitrix24.ru' },
    )
    const rejectedTenant = await call<ApiErrorDto>(
      owner,
      'POST',
      '/sources/oauth/bitrix24/complete',
      {
        code: 'bx-code-foreign',
        state: stateOf(otherTenant.body.authorizeUrl),
        nonce: otherTenant.body.nonce,
        domain: 'acme.bitrix24.ru',
      },
    )
    expect(rejectedTenant.status).toBe(502)
    expect(rejectedTenant.body.error.code).toBe('OAUTH_EXCHANGE_FAILED')

    const again = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/bitrix24/start`,
      { portal: 'acme.bitrix24.ru' },
    )
    const done = await call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/bitrix24/complete', {
      code: 'bx-code',
      state: stateOf(again.body.authorizeUrl),
      nonce: again.body.nonce,
      domain: 'acme.bitrix24.ru',
      serverDomain: 'evil.example',
    })
    expect(done.status).toBe(201)
    expect(done.text).not.toMatch(/bx-access|bx-refresh|bx-secret/)
    expect(bitrixRequests.some((u) => u.host === 'evil.example')).toBe(false)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(connection?.config?.['auth']).toEqual({
      kind: 'oauth2',
      client: 'bitrix24',
      paramName: 'auth',
    })
    expect(connection?.config?.['template']).toBe('bitrix24')
    const deal = bitrixRequests.find((u) => u.pathname === '/rest/crm.deal.list.json')
    expect(deal?.searchParams.get('auth')).toBe('bx-access')
  })
})

describe('oauth configuration', () => {
  const amoVars = {
    AMOCRM_CLIENT_ID: 'id',
    AMOCRM_CLIENT_SECRET: 'secret',
    AMOCRM_REDIRECT_URI: 'https://aera-platform.ru/api/connect/callback/amocrm',
  }

  it('is optional and absent without provider variables', () => {
    expect(loadApiConfig({}).oauth).toBeUndefined()
  })

  it('needs a long state secret, all three variables and an exact HTTPS redirect', () => {
    expect(() => loadApiConfig(amoVars)).toThrow(/AERA_OAUTH_STATE_SECRET/)
    const ok = loadApiConfig({ ...amoVars, AERA_OAUTH_STATE_SECRET: SECRET }).oauth
    expect(ok?.clients.amocrm?.clientId).toBe('id')
    expect(ok?.clients.bitrix24).toBeUndefined()
    expect(() =>
      loadApiConfig({ AMOCRM_CLIENT_ID: 'id', AERA_OAUTH_STATE_SECRET: SECRET }),
    ).toThrow(/must be set together/)
    expect(() =>
      loadApiConfig({
        ...amoVars,
        AMOCRM_REDIRECT_URI: 'http://aera-platform.ru/cb',
        AERA_OAUTH_STATE_SECRET: SECRET,
      }),
    ).toThrow(/HTTPS/)
    const bitrix = loadApiConfig({
      BITRIX24_CLIENT_ID: 'local.1',
      BITRIX24_CLIENT_SECRET: 'x',
      BITRIX24_REDIRECT_URI: 'https://aera-platform.ru/api/connect/callback/bitrix24',
      AERA_OAUTH_STATE_SECRET: SECRET,
    }).oauth?.clients.bitrix24
    expect(bitrix?.tokenUrl).toBe('https://oauth.bitrix24.tech/oauth/token/')
    const google = {
      GOOGLE_ADS_CLIENT_ID: 'g',
      GOOGLE_ADS_CLIENT_SECRET: 'x',
      GOOGLE_ADS_REDIRECT_URI: 'https://aera-platform.ru/api/connect/callback/google-ads',
      AERA_OAUTH_STATE_SECRET: SECRET,
    }
    expect(() => loadApiConfig(google)).toThrow(/GOOGLE_ADS_DEVELOPER_TOKEN/)
    expect(
      loadApiConfig({ ...google, GOOGLE_ADS_DEVELOPER_TOKEN: 'dev' }).oauth?.clients['google-ads'],
    ).toMatchObject({
      tokenUrl: 'https://oauth2.googleapis.com/token',
      tokenRequest: 'form',
      headers: { 'developer-token': 'dev' },
    })
    expect(
      loadApiConfig({
        GOOGLE_ANALYTICS_CLIENT_ID: 'ga',
        GOOGLE_ANALYTICS_CLIENT_SECRET: 'x',
        GOOGLE_ANALYTICS_REDIRECT_URI:
          'https://api.aera-platform.ru/v1/oauth/callback/google-analytics',
        AERA_OAUTH_STATE_SECRET: SECRET,
      }).oauth?.clients['google-analytics'],
    ).toMatchObject({ tokenUrl: 'https://oauth2.googleapis.com/token', tokenRequest: 'form' })
    expect(
      loadApiConfig({
        AIRTABLE_CLIENT_ID: 'air-app',
        AIRTABLE_CLIENT_SECRET: 'fixture-only',
        AIRTABLE_REDIRECT_URI: 'https://aera-platform.ru/api/connect/callback/airtable',
        AERA_OAUTH_STATE_SECRET: SECRET,
      }).oauth?.clients.airtable,
    ).toMatchObject({
      tokenUrl: 'https://airtable.com/oauth2/v1/token',
      tokenRequest: 'form',
      clientAuth: 'basic',
    })
    expect(() =>
      loadApiConfig({
        GOOGLE_ANALYTICS_CLIENT_ID: 'ga',
        GOOGLE_ANALYTICS_CLIENT_SECRET: 'x',
        GOOGLE_ANALYTICS_REDIRECT_URI:
          'https://aera-platform.ru/api/connect/callback/google-analytics',
        AERA_OAUTH_STATE_SECRET: SECRET,
      }),
    ).toThrow(/GOOGLE_ANALYTICS_REDIRECT_URI/)
    expect(
      loadApiConfig({
        YANDEX_DIRECT_CLIENT_ID: 'y',
        YANDEX_DIRECT_CLIENT_SECRET: 'x',
        YANDEX_DIRECT_REDIRECT_URI: 'https://aera-platform.ru/api/connect/callback/yandex-direct',
        AERA_OAUTH_STATE_SECRET: SECRET,
      }).oauth?.clients['yandex-direct']?.tokenUrl,
    ).toBe('https://oauth.yandex.ru/token')
  })
})

describe('api: generic oauth providers (ADR-018)', () => {
  it('lists every provider by its catalog preset id with the inputs the site must collect', async () => {
    const { call, owner } = await setup(OAUTH)
    const res = await call<OAuthProvidersDto>(owner, 'GET', '/oauth/providers')
    expect(res.body.providers).toEqual([
      { id: 'amocrm', configured: true, needsPortal: false, fields: [] },
      { id: 'kommo', configured: true, needsPortal: false, fields: [] },
      { id: 'bitrix24', configured: true, needsPortal: true, fields: [] },
      { id: 'drchrono', configured: false, needsPortal: false, fields: [] },
      {
        id: 'yandex-direct',
        configured: true,
        needsPortal: false,
        fields: ['clientLogin', 'currency', 'utmCampaign', 'utmSource', 'utmMedium'],
      },
      {
        id: 'vk-ads',
        configured: false,
        needsPortal: false,
        fields: ['currency', 'utmCampaign', 'utmSource', 'utmMedium'],
      },
      {
        id: 'google-ads',
        configured: true,
        needsPortal: false,
        fields: [
          'customerId',
          'loginCustomerId',
          'currency',
          'utmCampaign',
          'utmSource',
          'utmMedium',
        ],
      },
      {
        id: 'google-analytics',
        configured: true,
        needsPortal: false,
        fields: ['currency', 'timezone'],
      },
      {
        id: 'yandex_metrica',
        configured: true,
        needsPortal: false,
        fields: [],
      },
      { id: 'hubspot', configured: false, needsPortal: false, fields: ['currency'] },
      { id: 'pipedrive', configured: true, needsPortal: false, fields: [] },
      { id: 'zendesk_sell', configured: false, needsPortal: false, fields: [] },
      { id: 'keap', configured: false, needsPortal: false, fields: ['currency'] },
      // The store id comes back with consent, so only the currency is asked.
      { id: 'ecwid', configured: true, needsPortal: false, fields: ['currency'] },
      {
        id: 'airtable',
        configured: true,
        needsPortal: false,
        fields: [],
      },
      {
        id: MERCHANT_OAUTH_TEST_CASE.id,
        configured: true,
        needsPortal: false,
        fields: ['shop'],
      },
      { id: 'planfix', configured: false, needsPortal: false, fields: [] },
      {
        id: 'intercom',
        configured: true,
        needsPortal: false,
        fields: ['region'],
      },
      {
        id: 'meta-ads',
        configured: true,
        needsPortal: false,
        fields: ['adAccountId', 'utmCampaign', 'utmSource', 'utmMedium'],
      },
      // No application: the store issues the key, so only its address is asked.
      { id: 'woocommerce', configured: false, needsPortal: false, fields: ['siteUrl'] },
    ])
    for (const p of res.body.providers) expect(p.id).toMatch(/^[a-z0-9][a-z0-9_-]{0,47}$/)
  })

  it('lists agency advertisers and connects each one as its own Direct channel', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/yandex-direct/start`,
      { values: { currency: 'RUB' } },
    )
    const done = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/yandex-direct/complete',
      { code: 'ya-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(done.status, done.text).toBe(201)
    const base = `/workspaces/${workspaceId}/connections/${done.body.source.id}/yandex-direct/agency-clients`
    type Clients = { clients: { login: string; name: string; connected: boolean }[] }
    const list = await call<Clients>(owner, 'GET', base)
    expect(list.status, list.text).toBe(200)
    expect(list.body.clients.map((c) => [c.login, c.name, c.connected])).toEqual([
      ['shop-two', 'ООО Вторая', false],
      ['shop-one', 'ООО Первая', false],
    ])
    expect(list.text).not.toContain('ya-access')
    type Results = { results: { login: string; state: string; connectionId: string }[] }
    const connect = await call<Results>(owner, 'POST', base, { logins: ['shop-one', 'stranger'] })
    expect(connect.status, connect.text).toBe(201)
    expect(connect.body.results.map((r) => [r.login, r.state])).toEqual([
      ['shop-one', 'connected'],
      ['stranger', 'not_found'],
    ])
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const child = await repo.getConnection(connect.body.results[0]!.connectionId)
    expect(child?.displayName).toBe('Яндекс Директ · ООО Первая')
    expect(child?.sourceIdentity).toBe('rest-api:account:yandex-direct:300000001')
    const headers = child?.config?.['staticHeaders'] as Record<string, string>
    expect(headers['Client-Login']).toBe('shop-one')
    const again = await call<Clients>(owner, 'GET', base)
    expect(again.body.clients.find((c) => c.login === 'shop-one')?.connected).toBe(true)
    const repeat = await call<Results>(owner, 'POST', base, { logins: ['shop-one'] })
    expect(repeat.body.results[0]?.state).toBe('already_connected')
  })

  it('starts Yandex Direct without asking for optional UTM or currency fields', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/yandex-direct/start`,
      { values: {} },
    )
    expect(start.status, start.text).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin).toBe('https://oauth.yandex.ru')
    // Yandex defaults to the scopes granted to this registered OAuth client.
    const done = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/yandex-direct/complete',
      { code: 'ya-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(done.status, done.text).toBe(201)
  })

  it('connects Yandex Direct by consent as an auxiliary source with tokens in the vault', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/yandex-direct/start`,
      { values: { currency: 'RUB', utmCampaign: 'id' } },
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://oauth.yandex.ru/authorize')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('ya-client')
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://aera-platform.ru/api/connect/callback/yandex-direct',
    )
    expect(start.text).not.toContain('ya-secret')
    const done = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/yandex-direct/complete',
      { code: 'ya-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(done.status).toBe(201)
    expect(done.text).not.toMatch(/ya-access|ya-refresh|ya-secret/)
    const exchange = adsRequests.find((r) => r.url.host === 'oauth.yandex.ru')!
    expect(exchange.method).toBe('POST')
    expect(exchange.contentType).toBe('form')
    expect(new URLSearchParams(exchange.body).get('grant_type')).toBe('authorization_code')
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(connection).toMatchObject({ kind: 'auxiliary', category: 'advertising' })
    expect(connection?.config?.['auth']).toEqual({ kind: 'oauth2', client: 'yandex-direct' })
    expect(connection?.config?.['template']).toBe('yandex-direct')
    expect(connection?.sourceIdentity).toBe('rest-api:account:yandex-direct:219876543')
    const identityProbe = adsRequests.find((r) => r.url.pathname === '/json/v501/clients')
    expect(identityProbe?.headers['authorization']).toBe('Bearer ya-access')
    expect(JSON.parse(identityProbe?.body ?? '{}')).toEqual({
      method: 'get',
      params: { FieldNames: ['ClientId'] },
    })
    const stored = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: done.body.source.id,
    })
    expect(stored['accessToken']).toBe('ya-access')
    await api.syncIdle()
    const spend = (await repo.listRecords()).filter(
      (r) => r.canonicalType === 'marketing_performance',
    )
    expect(spend[0]?.attributes).toMatchObject({
      spend: { amountMinor: 9_020, currency: 'RUB' },
      utm: { campaign: '10002' },
    })
  })

  it('rejects a second Yandex Direct consent for the same verified advertiser without a duplicate', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const connect = async () => {
      const start = await call<OAuthStartDto>(
        owner,
        'POST',
        `/workspaces/${workspaceId}/sources/oauth/yandex-direct/start`,
        { values: {} },
      )
      expect(start.status).toBe(200)
      return call<OAuthCompletedDto & ApiErrorDto>(
        owner,
        'POST',
        '/sources/oauth/yandex-direct/complete',
        { code: 'ya-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
      )
    }
    const first = await connect()
    expect(first.status).toBe(201)
    const second = await connect()
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('SOURCE_ALREADY_CONNECTED')
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    expect(
      (await repo.listConnections()).filter((source) => source.providerKey === 'rest-api'),
    ).toHaveLength(1)
  })

  it('reconnects an OAuth source by new consent onto the same source and slot', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const values = { customerId: '123-456-7890', currency: 'USD' }
    const connect = async (body: Record<string, unknown>) => {
      const start = await call<OAuthStartDto>(
        owner,
        'POST',
        `/workspaces/${workspaceId}/sources/oauth/google-ads/start`,
        body,
      )
      expect(start.status).toBe(200)
      return call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/google-ads/complete', {
        code: 'g-code',
        state: stateOf(start.body.authorizeUrl),
        nonce: start.body.nonce,
      })
    }
    const first = await connect({ values })
    expect(first.status).toBe(201)
    await api.syncIdle()
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const count = (await repo.listConnections()).length

    const again = await connect({ values, connectionId: first.body.source.id })
    expect(again.status).toBe(201)
    expect(again.body.source.id).toBe(first.body.source.id)
    expect(first.body.source.reconnect).toEqual({ method: 'oauth', provider: 'google-ads' })
    expect(again.text).not.toMatch(/g-access|g-refresh|dev-token/)
    expect((await repo.listConnections()).length).toBe(count)
    const audit = await repo.listAudit()
    expect(
      audit.some(
        (entry) => entry.action === 'credential_changed' && entry.targetId === first.body.source.id,
      ),
    ).toBe(true)

    // Consent for another ads account cannot be written onto this source.
    const otherAccount = await connect({
      values: { ...values, customerId: '123-456-7891' },
      connectionId: first.body.source.id,
    })
    expect(otherAccount.status).toBe(409)
    expect((otherAccount.body as unknown as { error: { code: string } }).error.code).toBe(
      'SOURCE_ACCOUNT_MISMATCH',
    )
    // Nor consent for another provider.
    const foreign = await call<{ error: { code: string } }>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/pipedrive/start`,
      { values: { company: 'acme' }, connectionId: first.body.source.id },
    )
    expect(foreign.status).toBe(409)
    expect(foreign.body.error.code).toBe('SOURCE_ACCOUNT_MISMATCH')
    const missing = await call<{ error: { code: string } }>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/google-ads/start`,
      { values, connectionId: 'conn_nope' },
    )
    expect(missing.status).toBe(404)
  })

  it('does not reconnect Yandex Direct, whose consent does not name the account', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/yandex-direct/start`,
      { values: { currency: 'RUB', utmCampaign: 'id' } },
    )
    const first = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/yandex-direct/complete',
      { code: 'ya-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(first.status).toBe(201)
    expect(first.body.source.reconnect).toBeNull()
    const again = await call<{ error: { code: string } }>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/yandex-direct/start`,
      { values: { currency: 'RUB', utmCampaign: 'id' }, connectionId: first.body.source.id },
    )
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe('PRESET_RECONNECT_UNSUPPORTED')
  })

  it('validates start values per provider and sends the Google developer token server-side', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const bad = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/google-ads/start`,
      { values: { customerId: 'not-an-id' } },
    )
    expect(bad.status).toBe(422)
    const unknown = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/google-ads/start`,
      { values: { customerId: '123-456-7890', baseUrl: 'https://evil.example' } },
    )
    expect(unknown.status).toBe(422)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/google-ads/start`,
      { values: { customerId: '123-456-7890', currency: 'USD' } },
    )
    const url = new URL(start.body.authorizeUrl)
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/adwords')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.has('code_verifier')).toBe(false)
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(start.text).not.toContain('dev-token')
    const done = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/google-ads/complete',
      {
        code: 'g-code',
        state: stateOf(start.body.authorizeUrl),
        nonce: start.body.nonce,
      },
    )
    expect(done.status).toBe(201)
    expect(done.text).not.toContain('dev-token')
    const exchange = adsRequests.findLast(
      (request) => request.url.host === 'oauth2.googleapis.com',
    )!
    const verifier = new URLSearchParams(exchange.body).get('code_verifier')!
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(oauthPkceChallenge(verifier)).toBe(url.searchParams.get('code_challenge'))
    expect(start.text + done.text).not.toContain(verifier)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(JSON.stringify(connection?.config)).not.toContain('dev-token')
    const search = adsRequests.filter((r) => r.url.host === 'googleads.googleapis.com')
    expect(search.length).toBeGreaterThan(0)
    expect(search.every((r) => r.headers['developer-token'] === 'dev-token')).toBe(true)
  })

  it('connects Google Analytics by OAuth, discovers properties and activates only a selected one', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/google-analytics/start`,
      { values: { currency: 'RUB', timezone: '+03:00' } },
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/analytics.readonly')
    expect(url.searchParams.get('access_type')).toBe('offline')
    expect(url.searchParams.get('prompt')).toBe('consent')
    expect(start.text).not.toContain('ga-secret')

    const bypass = await call<ApiErrorDto>(
      owner,
      'POST',
      '/sources/oauth/google-analytics/complete',
      { code: 'ga-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(bypass.status).toBe(409)
    expect(bypass.body.error.code).toBe('OAUTH_SELECTION_REQUIRED')

    const discovered = await call<GoogleAnalyticsDiscoveryDto>(
      owner,
      'POST',
      '/sources/oauth/google-analytics/discover',
      { code: 'ga-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(discovered.status).toBe(200)
    expect(discovered.body.workspaceId).toBe(workspaceId)
    expect(discovered.body.properties).toEqual([
      {
        accountId: '10',
        accountName: 'AERA Test Account',
        propertyId: '222',
        propertyName: 'AERA App',
        propertyType: null,
      },
      {
        accountId: '10',
        accountName: 'AERA Test Account',
        propertyId: '111',
        propertyName: 'AERA Website',
        propertyType: 'PROPERTY_TYPE_ORDINARY',
      },
    ])
    expect(discovered.text).not.toMatch(/ga-access|ga-refresh|ga-secret/)

    const wrong = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/google-analytics/select', {
      selectionId: discovered.body.selectionId,
      propertyId: '999',
    })
    expect(wrong.status).toBe(400)
    expect(wrong.body.error.code).toBe('OAUTH_SELECTION_INVALID')

    const selected = await call<GoogleAnalyticsSelectedDto>(
      owner,
      'POST',
      '/sources/oauth/google-analytics/select',
      { selectionId: discovered.body.selectionId, propertyId: '111' },
    )
    expect(selected.status).toBe(201)
    expect(selected.text).not.toMatch(/ga-access|ga-refresh|ga-secret/)
    const replay = await call<ApiErrorDto>(
      owner,
      'POST',
      '/sources/oauth/google-analytics/select',
      { selectionId: discovered.body.selectionId, propertyId: '111' },
    )
    expect(replay.body.error.code).toBe('OAUTH_SELECTION_INVALID')

    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(selected.body.source.id)
    expect(connection?.config?.['template']).toBe('google-analytics')
    expect(connection?.config?.['resources']).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: '/properties/111:runReport' })]),
    )
    const stored = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: selected.body.source.id,
    })
    expect(stored['accessToken']).toBe('ga-access')
    expect(stored['refreshToken']).toBe('ga-refresh')
    await api.syncIdle()
    expect((await repo.listRecords()).some((record) => record.canonicalType === 'order')).toBe(true)
    expect(
      (await repo.listRecords()).some((record) => record.canonicalType === 'marketing_performance'),
    ).toBe(true)
  })


  it('does not expose or accept customer private Intercom Access Tokens', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const catalog = await call<{ presets: Array<{ id: string; oauthOnly?: boolean; fields: Array<{ key: string }> }> }>(
      owner, 'GET', '/connector-presets',
    )
    expect(catalog.status).toBe(200)
    const intercom = catalog.body.presets.find((p) => p.id === 'intercom')
    expect(intercom?.oauthOnly).toBe(true)
    expect(intercom?.fields.map((f) => f.key)).toEqual(['region'])
    const attempt = await call<ApiErrorDto>(
      owner, 'POST', `/workspaces/${workspaceId}/sources/presets/intercom`,
      { values: { region: 'eu', token: 'forbidden-user-private-token' } },
    )
    expect(attempt.status).toBe(409)
    expect(attempt.body.error.code).toBe('OAUTH_REQUIRED')
    expect(attempt.text).not.toContain('forbidden-user-private-token')
  })

  it('connects regional Intercom with access-only OAuth and refuses duplicate or foreign reconnect', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const startPath = `/workspaces/${workspaceId}/sources/oauth/intercom/start`
    const badRegion = await call<ApiErrorDto>(owner, 'POST', startPath, { values: { region: 'eu.evil.tld' } })
    expect(badRegion.status).toBe(422)
    const missingRegion = await call<ApiErrorDto>(owner, 'POST', startPath, {})
    expect(missingRegion.status).toBe(422)
    const begin = await call<OAuthStartDto>(owner, 'POST', startPath, { values: { region: 'eu' } })
    expect(begin.status).toBe(200)
    const auth = new URL(begin.body.authorizeUrl)
    expect(auth.origin + auth.pathname).toBe('https://app.eu.intercom.com/oauth')
    expect(auth.searchParams.get('client_id')).toBe('ic-client')
    expect(auth.searchParams.get('scope')).toBeNull()
    expect(auth.searchParams.get('state')).toBeTruthy()

    const body = { code: 'ic-eu', state: stateOf(begin.body.authorizeUrl), nonce: begin.body.nonce }
    const wrongNonce = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/intercom/complete', { ...body, nonce: 'wrong' })
    expect(wrongNonce.status).toBe(400)
    const done = await call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/intercom/complete', body)
    expect(done.status).toBe(201)
    expect(done.text).not.toMatch(/ic-eu-token|ic-fixture-secret/)
    const exchange = adsRequests.filter((r) => r.url.pathname === '/auth/eagle/token').at(-1)!
    expect(exchange.method).toBe('POST')
    expect(exchange.contentType).toBe('form')
    const form = new URLSearchParams(exchange.body)
    expect(form.get('client_id')).toBe('ic-client')
    expect(form.get('client_secret')).toBe('ic-fixture-secret')
    expect(form.get('code')).toBe('ic-eu')
    expect(form.has('grant_type')).toBe(false)
    expect(form.has('redirect_uri')).toBe(false)

    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connected = await repo.getConnection(done.body.source.id)
    expect(connected?.sourceIdentity).toContain('account:intercom:eu:workspace_primary')
    expect(connected?.config?.['baseUrl']).toBe('https://api.eu.intercom.io')
    expect(connected?.config?.['auth']).toEqual({ kind: 'oauth2', client: 'intercom' })
    const stored = await api.runtime.vault.get(repo, { workspaceId, connectionId: done.body.source.id })
    expect(stored['accessToken']).toBe('ic-eu-token')
    expect(stored['refreshToken']).toBeUndefined()
    expect(stored['expiresAt']).toBeUndefined()
    expect(stored['oauthLifecycle']).toBe('access_only')

    const again = await call<OAuthStartDto>(owner, 'POST', startPath, { values: { region: 'eu' } })
    const duplicate = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/intercom/complete', {
      code: 'ic-eu', state: stateOf(again.body.authorizeUrl), nonce: again.body.nonce,
    })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('SOURCE_ALREADY_CONNECTED')

    const reconnect = await call<OAuthStartDto>(owner, 'POST', startPath, {
      connectionId: done.body.source.id,
      values: { region: 'eu' },
    })
    expect(reconnect.status).toBe(200)
    const foreign = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/intercom/complete', {
      code: 'ic-foreign', state: stateOf(reconnect.body.authorizeUrl), nonce: reconnect.body.nonce,
    })
    expect(foreign.status).toBe(409)
    expect(foreign.body.error.code).toBe('SOURCE_ACCOUNT_MISMATCH')
    const after = await api.runtime.vault.get(repo, { workspaceId, connectionId: done.body.source.id })
    expect(after['accessToken']).toBe('ic-eu-token')
  })

  it('connects Pipedrive by consent with HTTP Basic client authentication at the token endpoint', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/pipedrive/start`,
      {},
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://oauth.pipedrive.com/oauth/authorize')
    expect(url.searchParams.get('client_id')).toBe('pd-client')
    // The returned token's api_domain identifies the company; an input domain is forbidden.
    const forced = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/pipedrive/start`,
      { values: { company: 'evil' } },
    )
    expect(forced.status).toBe(422)
    // Pipedrive scopes live on the app, so the consent URL carries none.
    expect(url.searchParams.has('scope')).toBe(false)
    const done = await call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/pipedrive/complete', {
      code: 'pd-code',
      state: stateOf(start.body.authorizeUrl),
      nonce: start.body.nonce,
    })
    expect(done.status).toBe(201)
    expect(done.text).not.toMatch(/pd-access|pd-refresh|pd-secret/)
    const exchange = adsRequests.find((r) => r.url.host === 'oauth.pipedrive.com')!
    expect(new URLSearchParams(exchange.body).has('client_secret')).toBe(false)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(connection?.config?.['auth']).toEqual({ kind: 'oauth2', client: 'pipedrive' })
    expect(connection?.config?.['baseUrl']).toBe('https://acme.pipedrive.com/api/v2')
  })

  it('connects an Ecwid store by consent without asking for its store id', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const refused = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/ecwid/start`,
      { values: { storeId: '42', currency: 'USD' } },
    )
    expect(refused.status).toBe(422)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/ecwid/start`,
      { values: { currency: 'USD' } },
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://my.ecwid.com/api/oauth/authorize')
    expect(url.searchParams.get('scope')).toBe('read_store_profile read_orders read_customers')
    // Ecwid names the store in its redirect; the code is exchanged only at that store's
    // token path, and anything but a numeric store id never reaches the token server.
    const tokenCalls = () => adsRequests.filter((r) => r.url.host === 'my.ecwid.com').length
    const before = tokenCalls()
    for (const params of [{}, { store_id: '1003/../x' }, { store_id: '0' }]) {
      const attempt = await call<OAuthStartDto>(
        owner,
        'POST',
        `/workspaces/${workspaceId}/sources/oauth/ecwid/start`,
        { values: { currency: 'USD' } },
      )
      const refused = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/ecwid/complete', {
        code: 'ec-code',
        state: stateOf(attempt.body.authorizeUrl),
        nonce: attempt.body.nonce,
        params,
      })
      expect(refused.status).toBeGreaterThanOrEqual(400)
    }
    expect(tokenCalls()).toBe(before)
    const retry = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/ecwid/start`,
      { values: { currency: 'USD' } },
    )
    const done = await call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/ecwid/complete', {
      code: 'ec-code',
      state: stateOf(retry.body.authorizeUrl),
      nonce: retry.body.nonce,
      params: { store_id: '1003' },
    })
    expect(done.status).toBe(201)
    expect(done.text).not.toMatch(/ec-access|ec-secret/)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(connection?.config?.['auth']).toEqual({ kind: 'oauth2', client: 'ecwid' })
    expect(connection?.config?.['baseUrl']).toBe('https://app.ecwid.com/api/v3/1003')
    const stored = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: done.body.source.id,
    })
    // Nothing to refresh: no refresh token and no expiry are stored.
    expect(Object.keys(stored)).not.toContain('refreshToken')
    expect(Object.keys(stored)).not.toContain('expiresAt')
    expect(stored['accessToken']).toBe('ec-access')
  })

  it('connects Metrica without a manual counter id or token and activates only the consented counter', async () => {
    const { api, call, owner, workspaceId, user } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/yandex_metrica/start`,
      {},
    )
    expect(start.status).toBe(200)
    expect(new URL(start.body.authorizeUrl).hostname).toBe('oauth.yandex.ru')
    const returned = await call<{
      selectionId: string
      counters: Array<{ id: string; name: string }>
    }>(owner, 'POST', '/sources/oauth/yandex_metrica/complete', {
      code: 'metrica-code',
      state: stateOf(start.body.authorizeUrl),
      nonce: start.body.nonce,
    })
    expect(returned.status, returned.text).toBe(200)
    expect(returned.body.counters).toEqual([
      { id: '123456', name: 'Primary site', site: 'site.example' },
      { id: '654321', name: 'Second site', site: 'other.example' },
    ])
    expect(returned.text).not.toContain('metrica-access')
    const id = returned.body.selectionId
    const foreign = await user(`another-${Math.random()}@oauth.example`)
    const lookup = `/sources/oauth/yandex_metrica/discovery/${id}`
    expect((await call(foreign, 'GET', lookup)).status).toBeGreaterThanOrEqual(400)
    expect((await call(owner, 'GET', lookup)).status).toBe(200)
    expect(
      (
        await call(owner, 'POST', '/sources/oauth/yandex_metrica/select', {
          selectionId: id,
          counterId: '999999',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    expect(await repo.listConnections()).toHaveLength(0)
    const selected = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/yandex_metrica/select',
      { selectionId: id, counterId: '123456' },
    )
    expect(selected.status).toBe(201)
    const source = await repo.getConnection(selected.body.source.id)
    expect(source?.displayName).toContain('Primary site')
    const creds = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: selected.body.source.id,
    })
    expect(creds['accessToken']).toBe('metrica-access')
    expect(
      (
        await call(owner, 'POST', '/sources/oauth/yandex_metrica/select', {
          selectionId: id,
          counterId: '123456',
        })
      ).status,
    ).toBeGreaterThanOrEqual(400)
  })

  it('continues an Airtable consent after API router replacement without OAuth reauthorization', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const started = await call<OAuthStartDto>(
      owner,
      'POST',
      '/workspaces/' + workspaceId + '/sources/oauth/airtable/start',
      {},
    )
    const consent = await call<{ selectionId: string }>(
      owner, 'POST', '/sources/oauth/airtable/complete',
      {
        code: 'air-code',
        state: stateOf(started.body.authorizeUrl),
        nonce: started.body.nonce,
      },
    )
    expect(consent.status).toBe(200)
    const oauthExchanges = () => adsRequests.filter((request) =>
      request.url.host === 'airtable.com' &&
      request.url.pathname === '/oauth2/v1/token').length
    const exchangeCount = oauthExchanges()
    const freshRouter = () => createApp({
      runtime: api.runtime,
      auth: api.auth,
      trackingSites: new Map(),
      corsOrigins: [],
      now,
      oauth: OAUTH,
      amoTransport: amo.transport,
      restTransport: bitrix,
    })
    const through = async (
      router: ReturnType<typeof createApp>, method: string, path: string, body?: unknown,
    ) => {
      const response = await router.request('/v1' + path, {
        method,
        headers: {
          authorization: 'Bearer ' + owner,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      return {
        status: response.status,
        body: await response.text(),
      }
    }
    const id = consent.body.selectionId
    const next = freshRouter()
    const discovery = await through(next, 'GET', '/sources/oauth/airtable/discovery/' + id)
    expect(discovery.status).toBe(200)
    const metadata = await through(next, 'GET',
      '/sources/oauth/airtable/discovery/' + id + '/tables/app12345678901234')
    expect(metadata.status).toBe(200)
    const first = await through(next, 'POST', '/sources/oauth/airtable/select-batch', {
      selectionId: id,
      tables: [{
        baseId: 'app12345678901234',
        tableId: 'tbl12345678901234',
        entity: 'booking',
      }],
      keepOpen: true,
    })
    expect(first.status).toBe(201)
    const finalRouter = freshRouter()
    expect((await through(finalRouter, 'GET',
      '/sources/oauth/airtable/discovery/' + id)).status).toBe(200)
    const second = await through(finalRouter, 'POST', '/sources/oauth/airtable/select-batch', {
      selectionId: id,
      tables: [{
        baseId: 'app12345678901234',
        tableId: 'tbl98765432109876',
        entity: 'product_or_service',
      }],
    })
    expect(second.status).toBe(201)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const sources = await repo.listConnections()
    expect(sources).toHaveLength(2)
    expect(new Set(sources.map((source) => source.config?.['oauthGrantId'])).size).toBe(1)
    expect(oauthExchanges()).toBe(exchangeCount)
    expect(first.body + second.body + metadata.body).not.toMatch(/air-refresh|air-access/)
    expect((await through(next, 'GET',
      '/sources/oauth/airtable/discovery/' + id)).status).toBeGreaterThanOrEqual(400)
  })

  it('connects Airtable via PKCE and only activates a user-selected authorized table', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const invalid = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/airtable/start`,
      { values: { baseId: 'app12345678901234', token: 'pat-is-not-accepted' } },
    )
    expect(invalid.status).toBe(422)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/airtable/start`,
      {},
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://airtable.com/oauth2/v1/authorize')
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://aera-platform.ru/api/connect/callback/airtable',
    )
    expect(url.searchParams.get('scope')).toBe('data.records:read schema.bases:read')
    expect(url.searchParams.get('scope')).not.toMatch(
      /workspacesAndBases|recordComments|user\.email/,
    )
    expect(url.searchParams.get('scope')).not.toMatch(/write|manage/)
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    const challenge = url.searchParams.get('code_challenge')
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const done = await call<{ selectionId: string; bases: Array<{ id: string; name: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      {
        code: 'air-code',
        state: stateOf(start.body.authorizeUrl),
        nonce: start.body.nonce,
      },
    )
    expect(done.status).toBe(200)
    expect(done.body.bases).toEqual([{ id: 'app12345678901234', name: 'Sales workspace' }])
    expect(done.body.selectionId).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(done.text).not.toMatch(/air-access|air-refresh|air-test-only/)
    // Several tests share the transport log. Inspect this consent's latest exchange,
    // not an unrelated earlier Airtable authorization.
    const exchange = adsRequests.findLast(
      (request) =>
        request.url.host === 'airtable.com' && request.url.pathname === '/oauth2/v1/token',
    )!
    const form = new URLSearchParams(exchange.body)
    expect(exchange.method).toBe('POST')
    expect(exchange.headers['authorization']).toBe(
      `Basic ${Buffer.from('air-client:air-test-only').toString('base64')}`,
    )
    expect(oauthPkceChallenge(form.get('code_verifier')!)).toBe(challenge)
    expect(form.has('client_secret')).toBe(false)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    expect(await repo.listConnections()).toHaveLength(0)
    const listing = await call<{ bases: Array<{ id: string; name: string }> }>(
      owner,
      'GET',
      `/sources/oauth/airtable/discovery/${done.body.selectionId}`,
    )
    expect(listing.status).toBe(200)
    expect(listing.body.bases).toEqual(done.body.bases)
    const tables = await call<{ tables: Array<{ id: string; name: string }> }>(
      owner,
      'GET',
      `/sources/oauth/airtable/discovery/${done.body.selectionId}/tables/app12345678901234`,
    )
    expect(tables.status).toBe(200)
    expect(tables.body.tables).toEqual([
      { id: 'tbl12345678901234', name: 'Orders' },
      { id: 'tbl98765432109876', name: 'Contacts' },
    ])
    const rejected = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/airtable/select', {
      selectionId: done.body.selectionId,
      baseId: 'app12345678901234',
      tableId: 'tbl11111111111111',
    })
    expect(rejected.status).toBeGreaterThanOrEqual(400)
    expect(await repo.listConnections()).toHaveLength(0)
    // An authorized table with no classification must never become a fabricated deal.
    const missingEntity = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/airtable/select', {
      selectionId: done.body.selectionId,
      baseId: 'app12345678901234',
      tableId: 'tbl12345678901234',
    })
    expect(missingEntity.status).toBe(400)
    expect(await repo.listConnections()).toHaveLength(0)
    const selected = await call<OAuthCompletedDto>(
      owner,
      'POST',
      '/sources/oauth/airtable/select',
      {
        selectionId: done.body.selectionId,
        baseId: 'app12345678901234',
        tableId: 'tbl12345678901234',
        entity: 'order',
      },
    )
    expect(selected.status).toBe(201)
    const connection = await repo.getConnection(selected.body.source.id)
    expect(connection?.config?.['auth']).toEqual({ kind: 'oauth2', client: 'airtable' })
    expect(connection?.config?.['baseUrl']).toBe('https://api.airtable.com/v0')
    const stored = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: selected.body.source.id,
    })
    expect(stored['accessToken']).toBe('air-access')
    expect(stored['refreshToken']).toBe('air-refresh-1')
    expect(stored['expiresAt']).toBeTruthy()
    expect(Object.keys(stored)).not.toContain('clientSecret')
    expect(adsRequests.some((req) => req.url.host === 'api.airtable.com')).toBe(true)
    const replay = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/airtable/select', {
      selectionId: done.body.selectionId,
      baseId: 'app12345678901234',
      tableId: 'tbl12345678901234',
    })
    expect(replay.status).toBeGreaterThanOrEqual(400)
  })

  it('selects all discovered Airtable tables in one grant, prevents foreign entries and replay', async () => {
    const { api, call, owner, workspaceId, user } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/airtable/start`,
      {},
    )
    const consent = await call<{ selectionId: string }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      { code: 'air-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(consent.status).toBe(200)
    const id = consent.body.selectionId
    const baseId = 'app12345678901234'
    const discovery = `/sources/oauth/airtable/discovery/${id}/tables/${baseId}`
    expect((await call(owner, 'GET', discovery)).status).toBe(200)
    const foreign = await user(`foreign-${Math.random()}@oauth.example`)
    expect((await call(foreign, 'GET', discovery)).status).toBeGreaterThanOrEqual(400)
    const tables = [
      { baseId, tableId: 'tbl12345678901234', entity: 'booking' },
      { baseId, tableId: 'tbl98765432109876', entity: 'product_or_service' },
    ]
    expect(
      (
        await call(owner, 'POST', '/sources/oauth/airtable/select-batch', {
          selectionId: id,
          tables: [...tables, tables[0]],
        })
      ).status,
    ).toBeGreaterThanOrEqual(400)
    expect(
      (
        await call(owner, 'POST', '/sources/oauth/airtable/select-batch', {
          selectionId: id,
          tables: [{ baseId, tableId: 'tbl11111111111111', entity: 'order' }],
        })
      ).status,
    ).toBeGreaterThanOrEqual(400)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    expect(await repo.listConnections()).toHaveLength(0)
    const result = await call<{ results: Array<{ status: string; sourceId?: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/select-batch',
      { selectionId: id, tables },
    )
    expect(result.status).toBe(201)
    expect(result.body.results.map((entry) => entry.status)).toEqual(['connected', 'connected'])
    expect(result.body.results.map((entry) => entry.sourceId)).toHaveLength(2)
    expect(new Set(result.body.results.map((entry) => entry.sourceId)).size).toBe(2)
    expect(await repo.listConnections()).toHaveLength(2)
    const replay = await call(owner, 'POST', '/sources/oauth/airtable/select-batch', {
      selectionId: id,
      tables,
    })
    expect(replay.status).toBeGreaterThanOrEqual(400)
    // A separately granted token cannot make an already-active table duplicate.
    const start2 = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/airtable/start`,
      {},
    )
    const consent2 = await call<{ selectionId: string }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      { code: 'air-code', state: stateOf(start2.body.authorizeUrl), nonce: start2.body.nonce },
    )
    await call(
      owner,
      'GET',
      `/sources/oauth/airtable/discovery/${consent2.body.selectionId}/tables/${baseId}`,
    )
    const duplicate = await call<{ results: Array<{ status: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/select-batch',
      { selectionId: consent2.body.selectionId, tables: [tables[0]] },
    )
    expect(duplicate.body.results[0]?.status).toBe('already_connected')
    expect(await repo.listConnections()).toHaveLength(2)
  })

  it('creates five real-shaped populated Airtable sources and imports their rows after OAuth consent', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH, true)
    const begin = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/airtable/start`,
      {},
    )
    expect(begin.status).toBe(200)
    const authorized = await call<{ selectionId: string; bases: Array<{ id: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      { code: 'air-five-code', state: stateOf(begin.body.authorizeUrl), nonce: begin.body.nonce },
    )
    expect(authorized.status).toBe(200)
    expect(authorized.body.bases.map((base) => base.id)).toEqual([
      'app11111111111111',
      'app22222222222222',
    ])
    for (const baseId of authorized.body.bases.map((base) => base.id)) {
      const discovery = await call<{ tables: Array<{ id: string }> }>(
        owner,
        'GET',
        `/sources/oauth/airtable/discovery/${authorized.body.selectionId}/tables/${baseId}`,
      )
      expect(discovery.status).toBe(200)
      expect(discovery.body.tables.map((table) => table.id)).toEqual(
        AIRTABLE_FIVE_TABLES.filter((table) => table.baseId === baseId).map(
          (table) => table.tableId,
        ),
      )
    }
    const selection = AIRTABLE_FIVE_TABLES.map((table) => ({
      baseId: table.baseId,
      tableId: table.tableId,
      entity: table.entity,
    }))
    const connected = await call<{ results: Array<{ status: string; sourceId?: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/select-batch',
      { selectionId: authorized.body.selectionId, tables: selection },
    )
    expect(connected.status).toBe(201)
    expect(connected.body.results.map((item) => item.status)).toEqual(
      Array.from({ length: AIRTABLE_FIVE_TABLES.length }, () => 'connected'),
    )
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connections = await repo.listConnections()
    expect(connections).toHaveLength(5)
    // Five datasets share one refresh-token family; unrelated grants do not.
    const grantIds = new Set(connections.map((source) => source.config?.['oauthGrantId']))
    expect(grantIds.size).toBe(1)
    expect([...grantIds][0]).toMatch(/^ag_[0-9a-f-]{36}$/i)
    expect(new Set(connections.map((connection) => connection.sourceIdentity)).size).toBe(5)
    await api.syncIdle()
    const imported = await repo.listRecords()
    for (const connection of connections)
      expect(
        imported.some((record) => record.connectionId === connection.id && !record.deleted),
      ).toBe(true)
  })

  it('connects one consent in multiple chunks and completes only on the final chunk', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH, true)
    const ws = '/workspaces/' + workspaceId
    const attempt = await call<SmartConnectAttemptCreatedDto>(
      owner,
      'POST',
      ws + '/smart-connect/attempts',
      { providerId: 'airtable', idempotencyKey: 'airtable-multiple-chunks' },
    )
    expect(attempt.status).toBe(201)
    const started = await call<OAuthStartDto>(owner, 'POST', ws + '/sources/oauth/airtable/start', {
      attemptId: attempt.body.attempt.id,
    })
    const consent = await call<{ selectionId: string; bases: Array<{ id: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      {
        code: 'air-five-code',
        state: stateOf(started.body.authorizeUrl),
        nonce: started.body.nonce,
      },
    )
    for (const base of consent.body.bases) {
      const tables = await call(
        owner,
        'GET',
        '/sources/oauth/airtable/discovery/' + consent.body.selectionId + '/tables/' + base.id,
      )
      expect(tables.status).toBe(200)
    }
    const chosen = AIRTABLE_FIVE_TABLES.map(({ baseId, tableId, entity }) => ({
      baseId,
      tableId,
      entity,
    }))
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const first = await call<{ connected: number; results: unknown[] }>(
      owner,
      'POST',
      '/sources/oauth/airtable/select-batch',
      { selectionId: consent.body.selectionId, tables: chosen.slice(0, 2), keepOpen: true },
    )
    expect(first.status).toBe(201)
    expect(first.body.connected).toBe(2)
    expect(await repo.getConnectAttempt(attempt.body.attempt.id)).toMatchObject({
      state: 'WAITING_PROVIDER_AUTH',
    })
    expect(await repo.listConnections()).toHaveLength(2)
    // A malformed "keepOpen" must fail before touching the grant or sources.
    const malformed = await call(owner, 'POST', '/sources/oauth/airtable/select-batch', {
      selectionId: consent.body.selectionId,
      tables: chosen.slice(2, 3),
      keepOpen: 'true',
    })
    expect(malformed.status).toBe(422)
    expect(await repo.listConnections()).toHaveLength(2)
    const second = await call<{ connected: number; results: unknown[] }>(
      owner,
      'POST',
      '/sources/oauth/airtable/select-batch',
      { selectionId: consent.body.selectionId, tables: chosen.slice(2) },
    )
    expect(second.status).toBe(201)
    expect(second.body.connected).toBe(3)
    const all = await repo.listConnections()
    expect(all).toHaveLength(5)
    expect(new Set(all.map((source) => source.config?.['oauthGrantId'])).size).toBe(1)
    expect(await repo.getConnectAttempt(attempt.body.attempt.id)).toMatchObject({
      state: 'COMPLETED_AUTHORIZED',
      failureCode: null,
    })
    const replay = await call(owner, 'POST', '/sources/oauth/airtable/select-batch', {
      selectionId: consent.body.selectionId,
      tables: chosen.slice(2),
    })
    expect(replay.status).toBeGreaterThanOrEqual(400)
    expect(await repo.listConnections()).toHaveLength(5)
  })

  it('recovers partial 4/5 Airtable batch under the same OAuth grant without duplicates', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH, true)
    const pending = await call<SmartConnectAttemptCreatedDto>(
      owner,
      'POST',
      '/workspaces/' + workspaceId + '/smart-connect/attempts',
      { providerId: 'airtable', idempotencyKey: 'airtable-partial-five-retry' },
    )
    expect(pending.status).toBe(201)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      '/workspaces/' + workspaceId + '/sources/oauth/airtable/start',
      { attemptId: pending.body.attempt.id },
    )
    expect(start.status).toBe(200)
    const consent = await call<{ selectionId: string; bases: Array<{ id: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      { code: 'air-five-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(consent.status).toBe(200)
    for (const base of consent.body.bases) {
      const discovery = await call(
        owner,
        'GET',
        '/sources/oauth/airtable/discovery/' + consent.body.selectionId + '/tables/' + base.id,
      )
      expect(discovery.status).toBe(200)
    }
    const selection = AIRTABLE_FIVE_TABLES.map(({ baseId, tableId, entity }) => ({
      baseId,
      tableId,
      entity,
    }))
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    try {
      airtableDeniedTable.id = selection[0]!.tableId
      const partial = await call<{
        connected: number
        results: Array<{ status: string; code?: string }>
      }>(owner, 'POST', '/sources/oauth/airtable/select-batch', {
        selectionId: consent.body.selectionId,
        tables: selection,
      })
      expect(partial.status).toBe(207)
      expect(partial.body.connected).toBe(4)
      expect(partial.body.results.map((entry) => entry.status)).toEqual([
        'failed',
        'connected',
        'connected',
        'connected',
        'connected',
      ])
      expect(partial.body.results[0]?.code).toBe('SOURCE_AUTH_SCOPE_MISSING')
      const firstFour = await repo.listConnections()
      expect(firstFour).toHaveLength(4)
      expect(await repo.getConnectAttempt(pending.body.attempt.id)).toMatchObject({
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'SOURCE_AUTH_SCOPE_MISSING',
      })
      const family = firstFour[0]?.config?.['oauthGrantId']
      expect(family).toMatch(/^ag_[0-9a-f-]{36}$/i)
      // The first four tables refreshed the single-use token family between
      // attempts. Airtable now rejects the original consent access token.
      const sharedStore = api.runtime.credentialStore(repo, firstFour[0]!)
      await repo.withCredentialLock('airtable-grant:' + family, async () => {
        const previous = await sharedStore.load()
        await sharedStore.save({
          ...previous,
          accessToken: 'air-five-access-new',
          refreshToken: 'air-five-refresh-new',
          expiresAt: new Date(clock + 3_600_000).toISOString(),
        })
      })
      airtableTokenRotated.enabled = true
      airtableDeniedTable.id = null
      const recovered = await call<{
        connected: number
        results: Array<{ status: string; sourceId?: string }>
      }>(owner, 'POST', '/sources/oauth/airtable/select-batch', {
        selectionId: consent.body.selectionId,
        tables: selection,
      })
      expect(recovered.status).toBe(207)
      expect(recovered.body.connected).toBe(1)
      expect(recovered.body.results.map((entry) => entry.status)).toEqual([
        'connected',
        'already_connected',
        'already_connected',
        'already_connected',
        'already_connected',
      ])
      const allFive = await repo.listConnections()
      expect(allFive).toHaveLength(5)
      expect(await repo.getConnectAttempt(pending.body.attempt.id)).toMatchObject({
        state: 'COMPLETED_AUTHORIZED',
        failureCode: null,
      })
      expect(new Set(allFive.map((entry) => entry.id)).size).toBe(5)
      expect(new Set(allFive.map((entry) => entry.config?.['oauthGrantId']))).toEqual(
        new Set([family]),
      )
      expect(
        (
          await call(owner, 'POST', '/sources/oauth/airtable/select-batch', {
            selectionId: consent.body.selectionId,
            tables: selection,
          })
        ).status,
      ).toBeGreaterThanOrEqual(400)
    } finally {
      airtableDeniedTable.id = null
      airtableTokenRotated.enabled = false
    }
  })

  it('uses the rotated grant token for a later single-table selection under one consent', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH, true)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      '/workspaces/' + workspaceId + '/sources/oauth/airtable/start',
      {},
    )
    expect(start.status).toBe(200)
    const consent = await call<{ selectionId: string; bases: Array<{ id: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      { code: 'air-five-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(consent.status).toBe(200)
    for (const base of consent.body.bases) {
      expect(
        (
          await call(
            owner,
            'GET',
            '/sources/oauth/airtable/discovery/' + consent.body.selectionId + '/tables/' + base.id,
          )
        ).status,
      ).toBe(200)
    }
    const [first, second] = AIRTABLE_FIVE_TABLES
    expect(first).toBeDefined()
    expect(second).toBeDefined()
    const chosen = { baseId: first!.baseId, tableId: first!.tableId, entity: first!.entity }
    const batch = await call<{ connected: number }>(
      owner,
      'POST',
      '/sources/oauth/airtable/select-batch',
      { selectionId: consent.body.selectionId, tables: [chosen], keepOpen: true },
    )
    expect(batch.status).toBe(201)
    expect(batch.body.connected).toBe(1)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const [source] = await repo.listConnections()
    expect(source).toBeDefined()
    const latest = await api.runtime.credentialStore(repo, source!).load()
    await api.runtime.vault.put(
      repo,
      {
        workspaceId,
        connectionId: source!.id,
        providerKey: source!.providerKey,
      },
      {
        ...latest,
        accessToken: 'air-five-access-new',
        refreshToken: 'air-refresh-new',
      },
      now().toISOString(),
    )
    try {
      airtableTokenRotated.enabled = true
      const selected = await call<{ source: { id: string } }>(
        owner,
        'POST',
        '/sources/oauth/airtable/select',
        {
          selectionId: consent.body.selectionId,
          baseId: second!.baseId,
          tableId: second!.tableId,
          entity: second!.entity,
        },
      )
      expect(selected.status).toBe(201)
      expect(selected.body.source.id).not.toBe(source!.id)
      const connections = await repo.listConnections()
      expect(connections).toHaveLength(2)
      expect(new Set(connections.map((item) => item.config?.['oauthGrantId'])).size).toBe(1)
      for (const item of connections) {
        const current = await api.runtime.credentialStore(repo, item).load()
        expect(current['accessToken']).toBe('air-five-access-new')
      }
    } finally {
      airtableTokenRotated.enabled = false
    }
  })

  it('persists the real 0/5 authorization failure and allows a no-new-consent retry', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH, true)
    const ws = '/workspaces/' + workspaceId
    const opened = await call<SmartConnectAttemptCreatedDto>(
      owner,
      'POST',
      ws + '/smart-connect/attempts',
      { providerId: 'airtable', idempotencyKey: 'airtable-five-read-denied-retry' },
    )
    expect(opened.status).toBe(201)
    const attemptId = opened.body.attempt.id
    const begin = await call<OAuthStartDto>(owner, 'POST', ws + '/sources/oauth/airtable/start', {
      attemptId,
    })
    expect(begin.status).toBe(200)
    const authorized = await call<{ selectionId: string; bases: Array<{ id: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      { code: 'air-five-code', state: stateOf(begin.body.authorizeUrl), nonce: begin.body.nonce },
    )
    expect(authorized.status).toBe(200)
    for (const base of authorized.body.bases) {
      expect(
        (
          await call(
            owner,
            'GET',
            '/sources/oauth/airtable/discovery/' +
              authorized.body.selectionId +
              '/tables/' +
              base.id,
          )
        ).status,
      ).toBe(200)
    }
    const tables = AIRTABLE_FIVE_TABLES.map(({ baseId, tableId, entity }) => ({
      baseId,
      tableId,
      entity,
    }))
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    try {
      airtableForceRead403.enabled = true
      const rejected = await call<{
        connected: number
        results: Array<{ status: string; code: string | null }>
      }>(owner, 'POST', '/sources/oauth/airtable/select-batch', {
        selectionId: authorized.body.selectionId,
        tables,
      })
      expect(rejected.status).toBe(207)
      expect(rejected.body.connected).toBe(0)
      expect(rejected.body.results).toHaveLength(5)
      expect(
        rejected.body.results.every(
          (result) => result.status === 'failed' && result.code === 'SOURCE_AUTH_SCOPE_MISSING',
        ),
      ).toBe(true)
      expect(await repo.listConnections()).toHaveLength(0)
      const attempt = await repo.getConnectAttempt(attemptId)
      expect(attempt).toMatchObject({
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'SOURCE_AUTH_SCOPE_MISSING',
        connectionId: null,
      })
      airtableForceRead403.enabled = false
      const recovered = await call<{
        connected: number
        results: Array<{ status: string }>
      }>(owner, 'POST', '/sources/oauth/airtable/select-batch', {
        selectionId: authorized.body.selectionId,
        tables,
      })
      expect(recovered.status).toBe(201)
      expect(recovered.body.connected).toBe(5)
      expect(recovered.body.results.every((result) => result.status === 'connected')).toBe(true)
      expect(await repo.listConnections()).toHaveLength(5)
      expect(await repo.getConnectAttempt(attemptId)).toMatchObject({
        state: 'COMPLETED_AUTHORIZED',
        failureCode: null,
      })
    } finally {
      airtableForceRead403.enabled = false
    }
  })

  it('reauthorizes all five Airtable sources only after every old table passes new-grant read', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH, true)
    const ws = '/workspaces/' + workspaceId
    const start = await call<OAuthStartDto>(owner, 'POST', ws + '/sources/oauth/airtable/start', {})
    expect(start.status).toBe(200)
    const consent = await call<{ selectionId: string; bases: Array<{ id: string }> }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      { code: 'air-five-code', state: stateOf(start.body.authorizeUrl), nonce: start.body.nonce },
    )
    expect(consent.status).toBe(200)
    for (const base of consent.body.bases) {
      expect(
        (
          await call(
            owner,
            'GET',
            '/sources/oauth/airtable/discovery/' + consent.body.selectionId + '/tables/' + base.id,
          )
        ).status,
      ).toBe(200)
    }
    const selection = AIRTABLE_FIVE_TABLES.map(({ baseId, tableId, entity }) => ({
      baseId,
      tableId,
      entity,
    }))
    const created = await call<{ connected: number }>(
      owner,
      'POST',
      '/sources/oauth/airtable/select-batch',
      { selectionId: consent.body.selectionId, tables: selection },
    )
    expect(created.status).toBe(201)
    expect(created.body.connected).toBe(5)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connections = (await repo.listConnections()).filter(
      (source) => source.config?.['template'] === 'airtable',
    )
    expect(connections).toHaveLength(5)
    expect(new Set(connections.map((source) => source.config?.['oauthGrantId'])).size).toBe(1)

    const target = connections[0]!
    const source = AIRTABLE_FIVE_TABLES.find(
      (table) =>
        target.config?.['resources'] &&
        Array.isArray(target.config['resources']) &&
        (target.config['resources'][0] as { path: string }).path ===
          '/' + table.baseId + '/' + table.tableId,
    )!
    const attempt = await call<SmartConnectAttemptCreatedDto>(
      owner,
      'POST',
      ws + '/smart-connect/attempts',
      {
        providerId: 'airtable',
        targetConnectionId: target.id,
        idempotencyKey: 'airtable-group-reauthorization',
      },
    )
    expect(attempt.status).toBe(201)
    const reconnect = await call<OAuthStartDto>(
      owner,
      'POST',
      ws + '/sources/oauth/airtable/start',
      {
        connectionId: target.id,
        attemptId: attempt.body.attempt.id,
      },
    )
    expect(reconnect.status).toBe(200)
    const renewed = await call<{ selectionId: string }>(
      owner,
      'POST',
      '/sources/oauth/airtable/complete',
      {
        code: 'air-five-regrant',
        state: stateOf(reconnect.body.authorizeUrl),
        nonce: reconnect.body.nonce,
      },
    )
    expect(renewed.status).toBe(200)
    expect(
      (
        await call(
          owner,
          'GET',
          '/sources/oauth/airtable/discovery/' +
            renewed.body.selectionId +
            '/tables/' +
            source.baseId,
        )
      ).status,
    ).toBe(200)
    const payload = {
      selectionId: renewed.body.selectionId,
      baseId: source.baseId,
      tableId: source.tableId,
      entity: source.entity,
    }
    const sibling = AIRTABLE_FIVE_TABLES.find((table) => table.tableId !== source.tableId)!
    try {
      airtableDeniedTable.id = sibling.tableId
      const denied = await call<ApiErrorDto>(
        owner,
        'POST',
        '/sources/oauth/airtable/select',
        payload,
      )
      expect(denied.status).toBe(422)
      expect(denied.body.error.code).toBe('SOURCE_AUTH_SCOPE_MISSING')
      expect(await repo.getConnectAttempt(attempt.body.attempt.id)).toMatchObject({
        state: 'WAITING_PROVIDER_AUTH',
        failureCode: 'SOURCE_AUTH_SCOPE_MISSING',
      })
      for (const connection of connections) {
        const stored = await api.runtime.vault.get(repo, {
          workspaceId,
          connectionId: connection.id,
        })
        expect(stored['accessToken']).toBe('air-five-access')
      }

      airtableDeniedTable.id = null
      const accepted = await call<OAuthCompletedDto>(
        owner,
        'POST',
        '/sources/oauth/airtable/select',
        payload,
      )
      expect(accepted.status).toBe(201)
      expect(accepted.body.source.id).toBe(target.id)
      expect(await repo.getConnectAttempt(attempt.body.attempt.id)).toMatchObject({
        state: 'COMPLETED_AUTHORIZED',
        failureCode: null,
        connectionId: target.id,
      })
      expect(
        (await repo.listConnections()).filter((entry) => entry.config?.['template'] === 'airtable'),
      ).toHaveLength(5)
      for (const connection of connections) {
        const stored = await api.runtime.credentialStore(repo, connection).load()
        expect(stored['accessToken']).toBe('air-five-access-new')
        expect(stored['refreshToken']).toBe('air-refresh-new')
        expect((await repo.getConnection(connection.id))?.health.status).toBe('syncing')
        expect((await repo.listSyncJobs(connection.id)).some((job) => job.state === 'queued')).toBe(
          true,
        )
      }
    } finally {
      airtableDeniedTable.id = null
    }
  })

  it('marks the owned Airtable attempt FAILED when a consumed callback cannot exchange tokens', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const ws = `/workspaces/${workspaceId}`
    const opened = await call<SmartConnectAttemptCreatedDto>(
      owner,
      'POST',
      `${ws}/smart-connect/attempts`,
      { providerId: 'airtable', idempotencyKey: 'airtable-bad-token-once' },
    )
    expect(opened.status).toBe(201)
    expect(opened.body.attempt.state).toBe('WAITING_PROVIDER_AUTH')
    const started = await call<OAuthStartDto>(owner, 'POST', `${ws}/sources/oauth/airtable/start`, {
      attemptId: opened.body.attempt.id,
    })
    expect(started.status).toBe(200)
    const failed = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/airtable/complete', {
      code: 'invalid-grant-code',
      state: stateOf(started.body.authorizeUrl),
      nonce: started.body.nonce,
    })
    expect(failed.status).toBe(502)
    expect(failed.body.error.code).toBe('OAUTH_EXCHANGE_FAILED')
    const progress = await call<{ attempt: { state: string; failureCode: string } }>(
      owner,
      'GET',
      `${ws}/smart-connect/attempts/${opened.body.attempt.id}`,
    )
    expect(progress.status).toBe(200)
    expect(progress.body.attempt).toMatchObject({
      state: 'FAILED',
      failureCode: 'OAUTH_EXCHANGE_FAILED',
    })
    expect(
      await (await api.runtime.store.forWorkspace(workspaceId)).listConnections(),
    ).toHaveLength(0)
    const replay = await call<ApiErrorDto>(owner, 'POST', '/sources/oauth/airtable/complete', {
      code: 'air-code',
      state: stateOf(started.body.authorizeUrl),
      nonce: started.body.nonce,
    })
    expect(replay.status).toBeGreaterThanOrEqual(400)
    expect(
      await (await api.runtime.store.forWorkspace(workspaceId)).listConnections(),
    ).toHaveLength(0)
  })

  it('binds a standalone merchant OAuth callback to the signed shop and stores an offline token', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const id = MERCHANT_OAUTH_TEST_CASE.id
    const invalid = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/${id}/start`,
      { values: { shop: 'qa-store.myshopify.com.evil.invalid' } },
    )
    expect(invalid.status).toBe(422)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/${id}/start`,
      { values: { shop: MERCHANT_OAUTH_TEST_CASE.shop } },
    )
    expect(start.status).toBe(200)
    const authorize = new URL(start.body.authorizeUrl)
    expect(authorize.origin).toBe(`https://${MERCHANT_OAUTH_TEST_CASE.shop}`)
    expect(authorize.pathname).toBe('/admin/oauth/authorize')
    expect(authorize.searchParams.get('scope')).toBe(MERCHANT_OAUTH_TEST_CASE.consentScope)
    expect(authorize.searchParams.get('scope')).not.toMatch(/write_/)
    expect(authorize.searchParams.get('client_id')).toBe(MERCHANT_OAUTH_TEST_CASE.client.clientId)
    expect(authorize.searchParams.get('redirect_uri')).toBe(
      MERCHANT_OAUTH_TEST_CASE.client.redirectUri,
    )
    expect(start.text).not.toContain(MERCHANT_OAUTH_TEST_CASE.client.clientSecret)

    const state = stateOf(start.body.authorizeUrl)
    const cb = MERCHANT_OAUTH_TEST_CASE.callback(state, now())
    const tokenCalls = () =>
      adsRequests.filter(
        (r) =>
          r.url.host === MERCHANT_OAUTH_TEST_CASE.shop &&
          r.url.pathname === MERCHANT_OAUTH_TEST_CASE.tokenPath,
      ).length
    const before = tokenCalls()
    const tampered = await call<ApiErrorDto>(owner, 'POST', `/sources/oauth/${id}/complete`, {
      ...cb,
      nonce: start.body.nonce,
      params: { ...cb.params, shop: 'other.myshopify.com' },
    })
    expect(tampered.status).toBe(400)
    expect(tokenCalls()).toBe(before)

    const done = await call<OAuthCompletedDto>(owner, 'POST', `/sources/oauth/${id}/complete`, {
      ...cb,
      nonce: start.body.nonce,
    })
    expect(tokenCalls(), `Token endpoint should have been called; status: ${done.status}`).toBe(
      before + 1,
    )
    // Assert the request shape before the response to distinguish an unsafe endpoint
    // refusal from an actual provider token refusal, without logging any credentials.
    expect(tokenCalls(), 'Shopify token endpoint reached exactly once').toBe(before + 1)
    const issued = adsRequests.find(
      (r) =>
        r.url.host === MERCHANT_OAUTH_TEST_CASE.shop &&
        r.url.pathname === MERCHANT_OAUTH_TEST_CASE.tokenPath,
    )
    expect(issued?.method, 'Shopify token exchange method').toBe('POST')
    expect(issued?.contentType, 'Shopify token exchange encoding').toBe('form')
    expect(done.status, done.text).toBe(201)
    expect(done.text).not.toMatch(/shopify-fixture-token|shopify-fixture-secret-only/)
    expect(tokenCalls()).toBe(before + 1)
    const exchange = adsRequests.find(
      (r) =>
        r.url.host === MERCHANT_OAUTH_TEST_CASE.shop &&
        r.url.pathname === MERCHANT_OAUTH_TEST_CASE.tokenPath,
    )!
    expect(exchange.method).toBe('POST')
    expect(exchange.contentType).toBe('form')
    const params = Object.fromEntries(new URLSearchParams(exchange.body)) as Record<string, string>
    expect(params['expiring']).toBe('1')
    expect(params['code']).toBe(cb.code)
    expect(params['client_id']).toBe(MERCHANT_OAUTH_TEST_CASE.client.clientId)
    expect(params['client_secret']).toBe(MERCHANT_OAUTH_TEST_CASE.client.clientSecret)
    expect(params).not.toHaveProperty('grant_type')
    const apiReq = adsRequests.find(
      (r) =>
        r.url.host === MERCHANT_OAUTH_TEST_CASE.shop &&
        r.url.pathname === MERCHANT_OAUTH_TEST_CASE.graphqlPath,
    )
    expect(apiReq?.headers['X-Shopify-Access-Token']).toBe(MERCHANT_OAUTH_TEST_CASE.accessToken)
    expect(apiReq?.headers['authorization']).toBeUndefined()

    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(connection?.config?.['auth']).toEqual({
      kind: 'oauth2',
      client: id,
      headerName: 'X-Shopify-Access-Token',
    })
    const stored = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: done.body.source.id,
    })
    expect(stored['accessToken']).toBe(MERCHANT_OAUTH_TEST_CASE.accessToken)
    expect(stored['oauthTokenUrl']).toBe(
      `https://${MERCHANT_OAUTH_TEST_CASE.shop}${MERCHANT_OAUTH_TEST_CASE.tokenPath}`,
    )
    expect(stored['oauthLifecycle']).toBeUndefined()
    expect(stored['refreshToken']).toBe('shopify-fixture-refresh-1')
    expect(stored['expiresAt']).toBeTruthy()
    expect(stored['clientSecret']).toBeUndefined()
  })

  it('rejects a standalone grant missing a required read scope before source activation', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const id = MERCHANT_OAUTH_TEST_CASE.id
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/${id}/start`,
      { values: { shop: MERCHANT_OAUTH_TEST_CASE.shop } },
    )
    expect(start.status).toBe(200)
    const cb = MERCHANT_OAUTH_TEST_CASE.callback(
      stateOf(start.body.authorizeUrl),
      now(),
      'narrow-code',
    )
    const before = (await (await api.runtime.store.forWorkspace(workspaceId)).listConnections())
      .length
    const denied = await call<ApiErrorDto>(owner, 'POST', `/sources/oauth/${id}/complete`, {
      ...cb,
      nonce: start.body.nonce,
    })
    expect(denied.status).toBeGreaterThanOrEqual(400)
    expect(
      (await (await api.runtime.store.forWorkspace(workspaceId)).listConnections()).length,
    ).toBe(before)
  })

  it('connects Meta Ads by consent with a long-lived token and no refresh token', async () => {
    const { api, call, owner, workspaceId } = await setup(OAUTH)
    const start = await call<OAuthStartDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/meta-ads/start`,
      { values: { adAccountId: 'act_1234567890' } },
    )
    expect(start.status).toBe(200)
    const url = new URL(start.body.authorizeUrl)
    expect(url.origin + url.pathname).toBe('https://www.facebook.com/v25.0/dialog/oauth')
    expect(url.searchParams.get('scope')).toBe('ads_read')
    expect(url.searchParams.get('client_id')).toBe('fb-client')
    const done = await call<OAuthCompletedDto>(owner, 'POST', '/sources/oauth/meta-ads/complete', {
      code: 'fb-code',
      state: stateOf(start.body.authorizeUrl),
      nonce: start.body.nonce,
    })
    expect(done.status).toBe(201)
    expect(done.text).not.toMatch(/fb-short|fb-long|fb-secret/)
    const repo = await api.runtime.store.forWorkspace(workspaceId)
    const connection = await repo.getConnection(done.body.source.id)
    expect(connection?.config?.['auth']).toEqual({
      kind: 'oauth2',
      client: 'meta-ads',
      paramName: 'access_token',
    })
    const stored = await api.runtime.vault.get(repo, {
      workspaceId,
      connectionId: done.body.source.id,
    })
    // Only the upgraded token is kept; it expires in ~60 days and then needs a reconnect.
    expect(stored['accessToken']).toBe('fb-long')
    expect(Object.keys(stored)).not.toContain('refreshToken')
    expect(Date.parse(stored['expiresAt']!) - clock).toBeGreaterThan(59 * 86_400_000)
    const insights = adsRequests.find((r) => r.url.pathname === '/v25.0/act_1234567890/insights')
    expect(insights?.url.searchParams.get('access_token')).toBe('fb-long')
  })

  it('refuses an unconfigured generic provider', async () => {
    const { call, owner, workspaceId } = await setup(OAUTH)
    const res = await call<ApiErrorDto>(
      owner,
      'POST',
      `/workspaces/${workspaceId}/sources/oauth/vk-ads/start`,
      {},
    )
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('OAUTH_NOT_CONFIGURED')
  })
})
