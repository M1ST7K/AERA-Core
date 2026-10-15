import type { ApiPreset, FieldValues, Preset } from './types'

const READS = {
  ru: 'Покупки и выручка, атрибуция покупок, ручные UTM-метки и маркетинговая воронка GA4 по источнику, каналу, кампании и посадочной странице: сессии, активные и вовлечённые пользователи, view_item, добавления в корзину, начало оформления, покупки и сегменты новых/возвращающихся пользователей.',
  en: 'Purchases and revenue, purchase attribution, manual UTM tags and the GA4 marketing funnel by source, medium, campaign and landing page: sessions, active and engaged users, view_item, add-to-cart, checkout, purchases and new/returning user segments.',
}

const reportBase = (values: FieldValues, key: string, dimensions: string[], metrics: string[]) => ({
  key,
  entityType: 'marketing_performance',
  path: `/properties/${values['propertyId']}:runReport`,
  method: 'POST',
  body: {
    dateRanges: [{ startDate: '{{since}}', endDate: '{{now}}' }],
    dimensions: dimensions.map((name) => ({ name })),
    metrics: metrics.map((name) => ({ name })),
    currencyCode: values['currency'],
    limit: '{{limit}}',
    offset: '{{offset}}',
  },
  dateFormat: 'date',
  maxLookbackDays: 365,
  responseRoot: 'rows',
  pagination: { kind: 'offset', in: 'body' },
  pageSize: 200,
  idPath: 'dimensionValues[0].value',
  idSuffixPaths: dimensions.slice(1).map((_, index) => `dimensionValues[${index + 1}].value`),
  createdAtPath: 'dimensionValues[0].value',
  timestampFormat: 'compact',
})

function trafficResource(values: FieldValues): Record<string, unknown> {
  return reportBase(
    values,
    'traffic',
    ['date', 'sessionSource', 'sessionMedium', 'sessionCampaignId', 'sessionCampaignName', 'landingPage'],
    [
      'sessions',
      'activeUsers',
      'engagedSessions',
      'itemViewEvents',
      'addToCarts',
      'checkouts',
      'ecommercePurchases',
      'transactions',
      'purchaseRevenue',
    ],
  )
}

function trafficMap(values: FieldValues) {
  return {
    campaignId: { path: 'dimensionValues[3].value' },
    campaignName: { path: 'dimensionValues[4].value' },
    landingPage: { path: 'dimensionValues[5].value' },
    sessions: { path: 'metricValues[0].value' },
    activeUsers: { path: 'metricValues[1].value' },
    engagedSessions: { path: 'metricValues[2].value' },
    views: { path: 'metricValues[3].value' },
    addToCarts: { path: 'metricValues[4].value' },
    checkouts: { path: 'metricValues[5].value' },
    conversions: { path: 'metricValues[6].value' },
    transactions: { path: 'metricValues[7].value' },
    conversionValue: { path: 'metricValues[8].value', unit: 'major' as const },
    currency: { fixed: values['currency']! },
    utm: {
      source: { path: 'dimensionValues[1].value' },
      medium: { path: 'dimensionValues[2].value' },
      campaign: { path: 'dimensionValues[4].value' },
    },
  }
}

function purchaseAttributionResource(values: FieldValues): Record<string, unknown> {
  return reportBase(
    values,
    'purchase_attribution',
    ['date', 'source', 'medium', 'campaignName'],
    ['ecommercePurchases', 'transactions', 'purchaseRevenue'],
  )
}

function purchaseAttributionMap(values: FieldValues) {
  return {
    campaignId: { fixed: 'ga4-purchase-attribution' },
    campaignName: { path: 'dimensionValues[3].value' },
    conversions: { path: 'metricValues[0].value' },
    transactions: { path: 'metricValues[1].value' },
    conversionValue: { path: 'metricValues[2].value', unit: 'major' as const },
    currency: { fixed: values['currency']! },
    utm: {
      source: { path: 'dimensionValues[1].value' },
      medium: { path: 'dimensionValues[2].value' },
      campaign: { path: 'dimensionValues[3].value' },
    },
  }
}

function utmResource(values: FieldValues): Record<string, unknown> {
  return reportBase(
    values,
    'utm_performance',
    [
      'date',
      'sessionManualSource',
      'sessionManualMedium',
      'sessionManualCampaignName',
      'sessionManualAdContent',
      'sessionManualTerm',
    ],
    ['sessions', 'activeUsers', 'engagedSessions', 'ecommercePurchases', 'transactions', 'purchaseRevenue'],
  )
}

function utmMap(values: FieldValues) {
  return {
    campaignId: { fixed: 'ga4-manual-utm' },
    campaignName: { path: 'dimensionValues[3].value' },
    sessions: { path: 'metricValues[0].value' },
    activeUsers: { path: 'metricValues[1].value' },
    engagedSessions: { path: 'metricValues[2].value' },
    conversions: { path: 'metricValues[3].value' },
    transactions: { path: 'metricValues[4].value' },
    conversionValue: { path: 'metricValues[5].value', unit: 'major' as const },
    currency: { fixed: values['currency']! },
    utm: {
      source: { path: 'dimensionValues[1].value' },
      medium: { path: 'dimensionValues[2].value' },
      campaign: { path: 'dimensionValues[3].value' },
      content: { path: 'dimensionValues[4].value' },
      term: { path: 'dimensionValues[5].value' },
    },
  }
}

function audienceResource(values: FieldValues): Record<string, unknown> {
  return reportBase(
    values,
    'audience_performance',
    ['date', 'newVsReturning', 'sessionSource', 'sessionMedium', 'sessionCampaignName'],
    ['sessions', 'activeUsers', 'ecommercePurchases', 'transactions', 'purchaseRevenue'],
  )
}

function audienceMap(values: FieldValues) {
  return {
    campaignId: { fixed: 'ga4-audience' },
    campaignName: { path: 'dimensionValues[4].value' },
    audienceType: { path: 'dimensionValues[1].value' },
    sessions: { path: 'metricValues[0].value' },
    activeUsers: { path: 'metricValues[1].value' },
    conversions: { path: 'metricValues[2].value' },
    transactions: { path: 'metricValues[3].value' },
    conversionValue: { path: 'metricValues[4].value', unit: 'major' as const },
    currency: { fixed: values['currency']! },
    utm: {
      source: { path: 'dimensionValues[2].value' },
      medium: { path: 'dimensionValues[3].value' },
      campaign: { path: 'dimensionValues[4].value' },
    },
  }
}

/** Keep purchase-as-order data and add typed acquisition, UTM, audience and funnel facts. */
export function withGoogleAnalyticsInsights(preset: Preset): Preset {
  if (preset.id !== 'google-analytics' || preset.method !== 'api') return preset
  const api = preset as ApiPreset
  return {
    ...api,
    reads: READS,
    build: (values) => {
      const base = api.build(values)
      const resources = base.resources.map((resource) => {
        if (resource['key'] !== 'purchases' || !resource['body'] || typeof resource['body'] !== 'object')
          return resource
        return {
          ...resource,
          body: { ...(resource['body'] as Record<string, unknown>), currencyCode: values['currency'] },
        }
      })
      return {
        ...base,
        resources: [
          ...resources,
          trafficResource(values),
          purchaseAttributionResource(values),
          utmResource(values),
          audienceResource(values),
        ],
        fieldMaps: {
          ...base.fieldMaps,
          traffic: trafficMap(values),
          purchase_attribution: purchaseAttributionMap(values),
          utm_performance: utmMap(values),
          audience_performance: audienceMap(values),
        },
      }
    },
  }
}
