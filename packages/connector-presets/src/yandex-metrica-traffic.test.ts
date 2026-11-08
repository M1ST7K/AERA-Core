import { describe, expect, it } from 'vitest'
import { compilePreset, presetById } from './index'

describe('Yandex Metrica website analytics', () => {
  it('ingests daily site visits without requiring ecommerce purchases', () => {
    const preset = presetById('yandex_metrica')
    expect(preset).toBeDefined()
    expect(preset?.reads.ru).toContain('Посещения')
    if (!preset || preset.method !== 'api') throw new Error('Metrica API preset missing')
    const config = preset.build({ counterId: '113697362', token: 'secret', currency: 'RUB' })
    const traffic = config.resources.find((resource) => resource.key === 'traffic_by_source')
    expect(traffic).toMatchObject({
      entityType: 'marketing_performance',
      path: '/data',
      query: {
        ids: '113697362',
        metrics: 'ym:s:visits,ym:s:users,ym:s:pageviews',
        dimensions: 'ym:s:date,ym:s:lastTrafficSource',
      },
      updatedSinceParam: 'date1',
      maxLookbackDays: 365,
      idPath: 'dimensions[0].name',
      idSuffixPaths: ['dimensions[1].id'],
    })
    expect(config.fieldMaps.traffic_by_source).toMatchObject({
      sessions: { path: 'metrics[0]' },
      activeUsers: { path: 'metrics[1]' },
      views: { path: 'metrics[2]' },
    })
    expect(config.resources.some((resource) => resource.key === 'purchases')).toBe(true)
    expect(
      compilePreset(preset, { counterId: '113697362', token: 'secret', currency: 'RUB' }).config
        .resources,
    ).toHaveLength(2)
  })
})
