import { describe, expect, it } from 'vitest'
import { NO_CAPABILITIES, type CanonicalRecord, type Connection } from '@aera/domain'
import { asksForMetricaData, metricaStoredTraffic } from './ask-aera-provider-traffic'

const period = { from: '2026-10-10T00:00:00.000Z', to: '2026-11-09T00:00:00.000Z' }
const source = (id: string, workspaceId: string, template: string): Connection => ({
  id, workspaceId, kind: 'auxiliary', position: 1,
  providerKey: 'rest-api', providerVersion: '1', displayName: id,
  accountDescriptor: id, category: 'other', capabilities: { ...NO_CAPABILITIES },
  health: { status: 'healthy', errorCount: 0 },
  createdAt: period.from, config: { template },
})
const row = (id: string, workspaceId: string, sessions: number, views?: number): CanonicalRecord => ({
  id: `${id}:${sessions}`, workspaceId, connectionId: id, canonicalType: 'marketing_performance',
  source: { providerEntityType: 'traffic_by_source', providerEntityId: `${id}:${sessions}` },
  mappingVersion: 1, attributes: { sessions, ...(views === undefined ? {} : { views }) },
  relations: {}, identifiers: [], crossReferences: [], presentFields: [],
  occurredAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z',
  deleted: false, provenance: { provider: 'rest', connectorVersion: '1' },
})
const input = (connections: Connection[], records: CanonicalRecord[]) => ({
  workspaceId: 'owner-ws', connections, records, period, days: 30, locale: 'ru' as const,
})

describe('ASK Yandex Metrica stored evidence', () => {
  it('recognizes named-source questions, not unrelated or mixed-source queries', () => {
    expect(asksForMetricaData('Сколько визитов из Яндекс Метрики?')).toBe(true)
    expect(asksForMetricaData('покажи данные metrica')).toBe(true)
    expect(asksForMetricaData('сравни Метрику и GA4')).toBe(false)
    expect(asksForMetricaData('Сколько продаж принесла Яндекс Метрика?')).toBe(false)
    expect(asksForMetricaData('Какой товар в Метрике купили чаще?')).toBe(false)
    expect(asksForMetricaData('сколько покупателей МойСклад')).toBe(false)
  })
  it('uses only the selected tenant and Metrica, never GA4 or another tenant', () => {
    const result = metricaStoredTraffic(input(
      [source('metrica','owner-ws','yandex_metrica'), source('ga','owner-ws','google-analytics'),
        source('foreign','other-ws','yandex_metrica')],
      [row('metrica','owner-ws',105,1192), row('ga','owner-ws',900,1800),
        row('foreign','other-ws',700,1300)],
    ))
    expect(result.connection?.id).toBe('metrica')
    expect(result.answer).toContain('105 визитов')
    expect(result.answer).toContain('1192 просмотров')
    expect(result.answer).not.toContain('900')
  })
  it('does not claim zero visits or partial views without actual reports', () => {
    const empty = metricaStoredTraffic(input([source('metrica','owner-ws','yandex_metrica')], []))
    expect(empty.answer).toContain('Это не ноль посещений')
    const partial = metricaStoredTraffic(input([source('metrica','owner-ws','yandex_metrica')],
      [row('metrica','owner-ws',20)]))
    expect(partial.answer).toContain('20 визитов')
    expect(partial.answer).toContain('не подтверждено')
  })
})
