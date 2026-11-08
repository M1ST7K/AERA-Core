import { describe, expect, it } from 'vitest'
import { parseRestConfig, syncWindow } from '@aera/connector-rest'
import { capLegacyMetricaLookback, verifiedMetricaTrafficCounter } from './registry'

const now = new Date('2026-11-08T02:00:00.000Z')
const ancient = '0001-01-01T00:00:00.000Z'

const config = (template: string, baseUrl = 'https://api-metrika.yandex.net/stat/v1') => {
  const parsed = parseRestConfig({
    baseUrl,
    template,
    auth: { kind: 'oauth2', client: 'yandex_metrica', scheme: 'OAuth' },
    resources: [
      {
        key: 'purchases',
        entityType: 'order',
        path: '/data',
        query: {
          ids: '113697362',
          metrics: 'ym:s:ecommerceRevenue',
          dimensions: 'ym:s:purchaseID,ym:s:date',
        },
        updatedSinceParam: 'date1',
        dateFormat: 'date',
        idPath: 'dimensions[0].name',
        pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit', firstOffset: 1 },
        pageSize: 200,
      },
    ],
  })
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors))
  return parsed.value
}

describe('Yandex Metrica legacy source compatibility', () => {
  it('bounds the first report after owner workspace unlimited history without touching database credentials', () => {
    const before = config('yandex_metrica')
    const patched = capLegacyMetricaLookback(before)
    expect(before.resources[0]?.maxLookbackDays).toBeUndefined()
    expect(patched.resources[0]?.maxLookbackDays).toBe(365)
    expect(syncWindow(patched.resources[0]!, ancient, now).since).toBe(
      new Date(now.getTime() - 365 * 86_400_000).toISOString(),
    )
    expect(patched.auth).toEqual(before.auth)
    expect(patched.resources[0]?.query).toEqual(before.resources[0]?.query)
    expect(patched.resources[1]).toMatchObject({
      key: 'traffic_by_source',
      entityType: 'marketing_performance',
      query: {
        ids: '113697362',
        metrics: 'ym:s:visits,ym:s:users,ym:s:pageviews',
        dimensions: 'ym:s:date,ym:s:lastTrafficSource',
      },
    })
    expect(before.resources).toHaveLength(1)
  })

  it('uses trusted mapping defaults only for the exact official site-traffic report', () => {
    const saved = config('yandex_metrica')
    expect(verifiedMetricaTrafficCounter(saved)).toBeNull()
    const augmented = capLegacyMetricaLookback(saved)
    expect(verifiedMetricaTrafficCounter(augmented)).toBe('113697362')

    const customMetric = {
      ...augmented,
      resources: augmented.resources.map((resource) =>
        resource.key === 'traffic_by_source'
          ? { ...resource, query: { ...resource.query, metrics: 'ym:s:pageviews' } }
          : resource,
      ),
    }
    expect(verifiedMetricaTrafficCounter(customMetric)).toBeNull()

    const wrongAccount = {
      ...augmented,
      resources: augmented.resources.map((resource) =>
        resource.key === 'traffic_by_source'
          ? { ...resource, query: { ...resource.query, ids: 'not-an-id' } }
          : resource,
      ),
    }
    expect(verifiedMetricaTrafficCounter(wrongAccount)).toBeNull()
  })

  it('never changes unrelated providers or customized shorter lookback', () => {
    const other = config('another_provider')
    expect(capLegacyMetricaLookback(other)).toBe(other)
    const changedHost = config('yandex_metrica', 'https://example.com/stat/v1')
    expect(capLegacyMetricaLookback(changedHost)).toBe(changedHost)
    const preset = config('yandex_metrica')
    preset.resources[0]!.maxLookbackDays = 30
    const extended = capLegacyMetricaLookback(preset)
    expect(extended.resources[0]?.maxLookbackDays).toBe(30)
    expect(extended.resources[1]?.key).toBe('traffic_by_source')
    expect(preset.resources).toHaveLength(1)
  })
})
