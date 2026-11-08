import type { ApiPreset, FieldValues, Preset } from './types'

const READS = {
  ru: 'Покупки и выручка, а также маркетинговая воронка GA4 по источнику, каналу, кампании и посадочной странице: сессии, активные и вовлечённые пользователи, просмотры, добавления в корзину, начало оформления и покупки.',
  en: 'Purchases and revenue plus the GA4 marketing funnel by source, medium, campaign and landing page: sessions, active and engaged users, views, add-to-carts, checkouts and purchases.',
}

/** Shared by fresh presets and grant-preserving read-only recovery of old GA4 connections. */
export function googleAnalyticsTrafficResource(values: FieldValues): Record<string, unknown> {
  return {
    key: 'traffic',
    entityType: 'marketing_performance',
    path: `/properties/${values['propertyId']}:runReport`,
    method: 'POST',
    body: {
      dateRanges: [{ startDate: '{{since}}', endDate: '{{now}}' }],
      dimensions: [
        { name: 'date' },
        { name: 'sessionSource' },
        { name: 'sessionMedium' },
        { name: 'sessionSourceMedium' },
        { name: 'sessionCampaignId' },
        { name: 'sessionCampaignName' },
        { name: 'landingPagePlusQueryString' },
      ],
      metrics: [
        { name: 'sessions' },
        { name: 'activeUsers' },
        { name: 'engagedSessions' },
        { name: 'screenPageViews' },
        { name: 'addToCarts' },
        { name: 'checkouts' },
        { name: 'ecommercePurchases' },
        { name: 'purchaseRevenue' },
      ],
      ...(values['currency'] ? { currencyCode: values['currency'] } : {}),
      limit: '{{limit}}',
      offset: '{{offset}}',
    },
    dateFormat: 'date',
    maxLookbackDays: 365,
    responseRoot: 'rows',
    pagination: { kind: 'offset', in: 'body' },
    pageSize: 200,
    idPath: 'dimensionValues[0].value',
    idSuffixPaths: [
      'dimensionValues[3].value',
      'dimensionValues[5].value',
      'dimensionValues[6].value',
    ],
    createdAtPath: 'dimensionValues[0].value',
    timestampFormat: 'compact',
  }
}

/** Do not invent a currency for historical connections that never saved one. */
export function googleAnalyticsTrafficMap(values: FieldValues) {
  return {
    campaignId: { path: 'dimensionValues[4].value' },
    campaignName: { path: 'dimensionValues[5].value' },
    landingPage: { path: 'dimensionValues[6].value' },
    sessions: { path: 'metricValues[0].value' },
    activeUsers: { path: 'metricValues[1].value' },
    engagedSessions: { path: 'metricValues[2].value' },
    views: { path: 'metricValues[3].value' },
    addToCarts: { path: 'metricValues[4].value' },
    checkouts: { path: 'metricValues[5].value' },
    conversions: { path: 'metricValues[6].value' },
    ...(values['currency']
      ? {
          conversionValue: { path: 'metricValues[7].value', unit: 'major' as const },
          currency: { fixed: values['currency']! },
        }
      : {}),
    utm: {
      source: { path: 'dimensionValues[1].value' },
      medium: { path: 'dimensionValues[2].value' },
      campaign: { path: 'dimensionValues[5].value' },
    },
  }
}

/** Keep the original purchase-as-order resource and add aggregated acquisition/funnel facts. */
export function withGoogleAnalyticsInsights(preset: Preset): Preset {
  if (preset.id !== 'google-analytics' || preset.method !== 'api') return preset
  const api = preset as ApiPreset
  return {
    ...api,
    reads: READS,
    build: (values) => {
      const base = api.build(values)
      const resources = base.resources.map((resource) => {
        if (
          resource['key'] !== 'purchases' ||
          !resource['body'] ||
          typeof resource['body'] !== 'object'
        )
          return resource
        return {
          ...resource,
          body: {
            ...(resource['body'] as Record<string, unknown>),
            currencyCode: values['currency'],
          },
        }
      })
      return {
        ...base,
        resources: [...resources, googleAnalyticsTrafficResource(values)],
        fieldMaps: { ...base.fieldMaps, traffic: googleAnalyticsTrafficMap(values) },
      }
    },
  }
}
