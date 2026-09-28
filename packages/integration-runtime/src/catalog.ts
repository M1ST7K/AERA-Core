import type { ConnectionCategory } from '@aera/domain'

export type CatalogWave = 'builtin' | 'phase1-business' | 'phase1-observability'
export type CatalogImplementationStatus = 'production' | 'beta' | 'development' | 'planned'
export type CatalogLiveVerification = 'verified' | 'required' | 'not_applicable'

export type CatalogSyncCapabilities = {
  initial: boolean
  incremental: boolean
  scheduled: boolean
  manual: boolean
  historicalBackfill: boolean
  webhookTriggered: boolean
}

export type ConnectorCatalogEntry = {
  providerKey: string
  displayName: string
  categories: ConnectionCategory[]
  wave: CatalogWave
  implementationStatus: CatalogImplementationStatus
  connectable: boolean
  liveVerification: CatalogLiveVerification
  apiVersion: string | null
  authMethods: string[]
  supportedObjects: string[]
  supportedMetrics: string[]
  supportedDimensions: string[]
  sync: CatalogSyncCapabilities
  writeActionsEnabled: boolean
  availabilityNotes: string[]
  setupNotes: string[]
}

const NO_SYNC: CatalogSyncCapabilities = {
  initial: false,
  incremental: false,
  scheduled: false,
  manual: false,
  historicalBackfill: false,
  webhookTriggered: false,
}

function planned(
  providerKey: string,
  displayName: string,
  categories: ConnectionCategory[],
  wave: Extract<CatalogWave, 'phase1-business' | 'phase1-observability'>,
): ConnectorCatalogEntry {
  return {
    providerKey,
    displayName,
    categories,
    wave,
    implementationStatus: 'planned',
    connectable: false,
    liveVerification: 'required',
    apiVersion: null,
    authMethods: [],
    supportedObjects: [],
    supportedMetrics: [],
    supportedDimensions: [],
    sync: NO_SYNC,
    writeActionsEnabled: false,
    availabilityNotes: [],
    setupNotes: [
      'Official API contract and live/sandbox verification are required before enabling connection.',
    ],
  }
}

const BUILTINS: ConnectorCatalogEntry[] = [
  {
    providerKey: 'aera-tracking',
    displayName: 'AERA Tracking',
    categories: ['analytics'],
    wave: 'builtin',
    implementationStatus: 'production',
    connectable: true,
    liveVerification: 'not_applicable',
    apiVersion: '1',
    authMethods: ['first_party_site_key'],
    supportedObjects: ['web_session'],
    supportedMetrics: ['sessions'],
    supportedDimensions: ['utm_source', 'utm_medium', 'utm_campaign', 'landing_page'],
    sync: { ...NO_SYNC, webhookTriggered: true },
    writeActionsEnabled: false,
    availabilityNotes: [],
    setupNotes: [],
  },
  {
    providerKey: 'rest-api',
    displayName: 'Generic REST API',
    categories: ['custom_api', 'observability', 'other'],
    wave: 'builtin',
    implementationStatus: 'beta',
    connectable: true,
    liveVerification: 'not_applicable',
    apiVersion: null,
    authMethods: ['none', 'bearer', 'api_key_header', 'basic'],
    supportedObjects: [
      'customer',
      'lead',
      'opportunity',
      'booking',
      'order',
      'payment',
      'operational_signal',
    ],
    supportedMetrics: [],
    supportedDimensions: [],
    sync: {
      initial: true,
      incremental: true,
      scheduled: true,
      manual: true,
      historicalBackfill: true,
      webhookTriggered: false,
    },
    writeActionsEnabled: false,
    availabilityNotes: [
      'User-configured public HTTPS APIs only; egress policy is enforced server-side.',
    ],
    setupNotes: ['Field mapping must be validated before activation.'],
  },
  {
    providerKey: 'generic-webhook',
    displayName: 'Generic Webhook',
    categories: ['custom_api', 'observability', 'other'],
    wave: 'builtin',
    implementationStatus: 'development',
    connectable: false,
    liveVerification: 'not_applicable',
    apiVersion: '1',
    authMethods: ['hmac_webhook'],
    supportedObjects: [
      'customer',
      'lead',
      'opportunity',
      'booking',
      'order',
      'payment',
      'operational_signal',
    ],
    supportedMetrics: [],
    supportedDimensions: [],
    sync: { ...NO_SYNC, webhookTriggered: true },
    writeActionsEnabled: false,
    availabilityNotes: [],
    setupNotes: ['Connector runtime exists; user-facing connection flow is not enabled yet.'],
  },
]

export const PHASE1_BUSINESS_PROVIDER_KEYS = [
  'bitrix24',
  'amocrm',
  'hubspot',
  'retailcrm',
  'google_ads',
  'yandex_direct',
  'vk_ads',
  'meta_ads',
  'google_analytics_4',
  'yandex_metrica',
  'google_search_console',
  'calltouch',
  'comagic',
  'roistat',
  'ozon',
  'wildberries',
  'yandex_market',
  '1c',
  'moysklad',
  'google_sheets',
] as const

const PHASE1_BUSINESS: ConnectorCatalogEntry[] = [
  planned('bitrix24', 'Bitrix24', ['crm'], 'phase1-business'),
  planned('amocrm', 'amoCRM', ['crm'], 'phase1-business'),
  {
    providerKey: 'hubspot',
    displayName: 'HubSpot CRM',
    categories: ['crm', 'sales'],
    wave: 'phase1-business',
    implementationStatus: 'beta',
    connectable: true,
    liveVerification: 'required',
    apiVersion: '2026-09',
    authMethods: ['oauth2'],
    supportedObjects: ['contacts', 'deals'],
    supportedMetrics: ['customers', 'expected_revenue'],
    supportedDimensions: ['dealstage'],
    sync: {
      initial: true,
      incremental: true,
      scheduled: true,
      manual: true,
      historicalBackfill: true,
      webhookTriggered: false,
    },
    writeActionsEnabled: false,
    availabilityNotes: [
      'Public app installation and granted account scopes determine accessible CRM data.',
    ],
    setupNotes: [
      'OAuth connection lifecycle and live/sandbox verification are still required before enabling connection in the UI.',
    ],
  },
  planned('retailcrm', 'RetailCRM', ['crm', 'orders'], 'phase1-business'),
  planned('google_ads', 'Google Ads', ['advertising'], 'phase1-business'),
  {
    providerKey: 'yandex_direct',
    displayName: 'Yandex Direct',
    categories: ['advertising'],
    wave: 'phase1-business',
    implementationStatus: 'beta',
    connectable: true,
    liveVerification: 'required',
    apiVersion: 'v501',
    authMethods: ['oauth2'],
    supportedObjects: ['campaign_performance'],
    supportedMetrics: [
      'ad_spend',
      'impressions',
      'clicks',
      'ctr',
      'cpc',
      'cpm',
      'conversions',
      'cpa',
      'conversion_value',
      'roas',
    ],
    supportedDimensions: ['date', 'campaign_id', 'ad_network_type'],
    sync: {
      initial: true,
      incremental: true,
      scheduled: true,
      manual: true,
      historicalBackfill: true,
      webhookTriggered: false,
    },
    writeActionsEnabled: false,
    availabilityNotes: [
      'Yandex Direct API access and OAuth application approval determine live availability.',
      'Agency accounts require advertiser selection; that account-selection UI is not enabled yet.',
    ],
    setupNotes: [
      'OAuth requires the direct:api scope.',
      'Live or official sandbox verification is required before production status.',
    ],
  },
  planned('vk_ads', 'VK Ads', ['advertising'], 'phase1-business'),
  planned('meta_ads', 'Meta Ads', ['advertising'], 'phase1-business'),
  planned('google_analytics_4', 'Google Analytics 4', ['analytics'], 'phase1-business'),
  planned('yandex_metrica', 'Yandex Metrica', ['analytics'], 'phase1-business'),
  planned('google_search_console', 'Google Search Console', ['analytics'], 'phase1-business'),
  planned('calltouch', 'Calltouch', ['call_tracking'], 'phase1-business'),
  planned('comagic', 'CoMagic', ['call_tracking'], 'phase1-business'),
  planned('roistat', 'Roistat', ['call_tracking', 'analytics'], 'phase1-business'),
  planned('ozon', 'Ozon', ['marketplace', 'orders', 'inventory'], 'phase1-business'),
  planned('wildberries', 'Wildberries', ['marketplace', 'orders', 'inventory'], 'phase1-business'),
  planned(
    'yandex_market',
    'Yandex Market',
    ['marketplace', 'orders', 'inventory'],
    'phase1-business',
  ),
  planned('1c', '1C', ['accounting', 'erp'], 'phase1-business'),
  planned('moysklad', 'MoySklad', ['accounting', 'erp', 'inventory'], 'phase1-business'),
  planned('google_sheets', 'Google Sheets', ['other'], 'phase1-business'),
]

const PHASE1_OBSERVABILITY: ConnectorCatalogEntry[] = [
  planned('grafana', 'Grafana', ['observability'], 'phase1-observability'),
  planned('prometheus', 'Prometheus-compatible metrics', ['observability'], 'phase1-observability'),
  planned('sentry', 'Sentry', ['observability'], 'phase1-observability'),
  planned('vercel', 'Vercel', ['observability'], 'phase1-observability'),
  planned('cloudflare', 'Cloudflare', ['observability'], 'phase1-observability'),
]

const CATALOG = [...BUILTINS, ...PHASE1_BUSINESS, ...PHASE1_OBSERVABILITY] as const

export function integrationCatalog(): readonly ConnectorCatalogEntry[] {
  return CATALOG
}
