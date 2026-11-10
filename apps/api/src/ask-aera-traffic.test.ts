import { describe, expect, it } from 'vitest'
import type { CanonicalRecord, Connection, Period } from '@aera/domain'
import { analyticsTrafficQuestion, observedProviderTraffic } from './ask-aera-traffic'

const workspaceId = 'ws_traffic_a'
const period = {
  from: '2026-10-11T00:00:00.000Z',
  to: '2026-11-10T00:00:00.000Z',
} as Period

function connection(id: string, template: string, workspace = workspaceId): Connection {
  return {
    id,
    workspaceId: workspace,
    providerKey: 'rest-api',
    config: { template },
    health: { status: 'healthy' },
  } as unknown as Connection
}
function record(
  id: string,
  connectionId: string,
  sessions: number,
  views: number,
  workspace = workspaceId,
  deleted = false,
): CanonicalRecord {
  return {
    id,
    workspaceId: workspace,
    connectionId,
    canonicalType: 'marketing_performance',
    occurredAt: '2026-11-01T00:00:00.000Z',
    deleted,
    attributes: { sessions, views, activeUsers: sessions },
  } as unknown as CanonicalRecord
}

describe('ASK read-only provider traffic observations', () => {
  it('only intercepts explicit provider traffic, not OAuth/help/other provider questions', () => {
    expect(analyticsTrafficQuestion('Покажи посещения Яндекс Метрики за месяц')).toBe('metrica')
    expect(analyticsTrafficQuestion('Сколько просмотров страниц в Google Analytics GA4?')).toBe(
      'ga4',
    )
    expect(analyticsTrafficQuestion('Какие данные Яндекс Метрики доступны?')).toBe('metrica')
    expect(analyticsTrafficQuestion('Как переподключить Яндекс Метрику?')).toBeNull()
    expect(
      analyticsTrafficQuestion(
        'Проверь источники Airtable, МойСклад и Яндекс Метрика: доступ, данные, ошибки и синхронизацию',
      ),
    ).toBeNull()
    expect(analyticsTrafficQuestion('Сколько оплаченных заказов МойСклада?')).toBeNull()
  })

  it('returns actual stored Metrica visits/views without adding GA4, deleted or foreign rows', () => {
    const result = observedProviderTraffic({
      workspaceId,
      provider: 'metrica',
      period,
      days: 30,
      locale: 'ru',
      connections: [
        connection('ym', 'yandex_metrica'),
        connection('ga', 'google-analytics'),
        connection('foreign', 'yandex_metrica', 'ws_foreign'),
      ],
      records: [
        record('valid', 'ym', 7, 18),
        record('ga-row', 'ga', 1000, 3000),
        record('deleted', 'ym', 500, 2000, workspaceId, true),
        record('other-workspace', 'ym', 100, 800, 'ws_foreign'),
      ],
    })
    expect(result.source?.id).toBe('ym')
    expect(result.answer).toContain('посещения — 7')
    expect(result.answer).toContain('просмотры страниц — 18')
    expect(result.answer).toContain('Уникальных посетителей за весь период')
    expect(result.answer).not.toContain('1000')
    expect(result.answer).not.toContain('500')
  })

  it('never presents healthy but empty GA4 as synced data or fake zero', () => {
    const result = observedProviderTraffic({
      workspaceId,
      provider: 'ga4',
      period,
      days: 30,
      locale: 'ru',
      connections: [connection('ga', 'google-analytics')],
      records: [record('ym', 'ym', 20, 42)],
    })
    expect(result.source?.id).toBe('ga')
    expect(result.answer).toContain('нет сохранённых наблюдений')
    expect(result.answer).not.toContain('посещения — 0')
  })

  it('hides provider state when it is not connected in the requesting workspace', () => {
    const result = observedProviderTraffic({
      workspaceId,
      provider: 'metrica',
      period,
      days: 30,
      locale: 'en',
      connections: [connection('foreign', 'yandex_metrica', 'ws_foreign')],
      records: [record('other', 'foreign', 20, 40, 'ws_foreign')],
    })
    expect(result.source).toBeNull()
    expect(result.answer).toContain('No connected Yandex Metrica')
  })
})
