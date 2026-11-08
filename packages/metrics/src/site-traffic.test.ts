import { describe, expect, it } from 'vitest'
import { NO_CAPABILITIES, type CanonicalRecord, type Connection } from '@aera/domain'
import { siteTrafficForPeriod } from './site-traffic'

const period = { from: '2026-10-10T00:00:00.000Z', to: '2026-11-09T00:00:00.000Z' }
const connection = (
  id: string,
  template: string,
  health: Connection['health']['status'] = 'healthy',
): Connection => ({
  id,
  workspaceId: 'ws',
  kind: 'auxiliary',
  position: 1,
  providerKey: 'rest-api',
  providerVersion: '1',
  displayName: id,
  accountDescriptor: id,
  category: 'other',
  capabilities: { ...NO_CAPABILITIES, marketingPerformance: true },
  health: { status: health, errorCount: 0 },
  createdAt: period.from,
  config: { template },
})
const record = (
  connectionId: string,
  sessions: number,
  date = '2026-11-01T00:00:00.000Z',
  extra: Partial<CanonicalRecord['attributes']> = {},
): CanonicalRecord => ({
  id: `${connectionId}:${date}:${sessions}`,
  workspaceId: 'ws',
  connectionId,
  canonicalType: 'marketing_performance',
  source: { providerEntityType: 'traffic_by_source', providerEntityId: `${date}:${sessions}` },
  mappingVersion: 1,
  attributes: { sessions, ...extra },
  relations: {},
  identifiers: [],
  crossReferences: [],
  presentFields: [],
  occurredAt: date,
  updatedAt: date,
  deleted: false,
  provenance: { provider: 'rest', connectorVersion: '1' },
})

describe('site-traffic report selection', () => {
  it('reads Metrica visits without counting daily rows as single sessions', () => {
    const metrica = connection('metrica', 'yandex_metrica')
    const answer = siteTrafficForPeriod(
      [metrica],
      [record('metrica', 134), record('metrica', 61, '2026-11-02T00:00:00.000Z')],
      period,
    )
    expect(answer.visits).toBe(195)
    expect(answer.connection?.id).toBe('metrica')
    expect(answer.records).toHaveLength(2)
  })
  it('selects one analytics source; GA4 plus Metrica must never double visits', () => {
    const sources = [connection('ga', 'google-analytics'), connection('metrica', 'yandex_metrica')]
    expect(
      siteTrafficForPeriod(sources, [record('ga', 100), record('metrica', 50)], period).visits,
    ).toBe(50)
    expect(siteTrafficForPeriod(sources, [record('ga', 100)], period).visits).toBe(100)
  })
  it('does not mislabel ad spend or unrelated records as site visitors', () => {
    const sources = [connection('ads', 'yandex-direct'), connection('metrica', 'yandex_metrica')]
    const ads = record('ads', 500, undefined, { spend: { amountMinor: 300, currency: 'RUB' } })
    expect(siteTrafficForPeriod(sources, [ads], period).visits).toBeNull()
  })
  it('does not turn historical traffic into an invented zero for an uncovered period', () => {
    const metrica = connection('metrica', 'yandex_metrica')
    const older = record('metrica', 130, '2026-10-01T00:00:00.000Z')
    const uncovered = siteTrafficForPeriod([metrica], [older], period)
    expect(uncovered.connection?.id).toBe('metrica')
    expect(uncovered.records).toHaveLength(0)
    expect(uncovered.visits).toBeNull()
    const noImport = siteTrafficForPeriod([metrica], [], period)
    expect(noImport.connection?.id).toBe('metrica')
    expect(noImport.visits).toBeNull()
    // A zero row within the selected period is genuinely observed and remains zero.
    expect(siteTrafficForPeriod([metrica], [record('metrica', 0)], period).visits).toBe(0)
  })
  it('does not let an old healthy Metrica period conceal current GA4 visits', () => {
    const sources = [connection('metrica', 'yandex_metrica'), connection('ga', 'google-analytics')]
    const oldMetrica = record('metrica', 150, '2026-10-01T00:00:00.000Z')
    const currentGa = record('ga', 55)
    const selected = siteTrafficForPeriod(sources, [oldMetrica, currentGa], period)
    expect(selected.connection?.id).toBe('ga')
    expect(selected.visits).toBe(55)
    // Even a current-period zero row is observed data, unlike absent rows.
    expect(
      siteTrafficForPeriod(sources, [oldMetrica, record('metrica', 0), currentGa], period).visits,
    ).toBe(0)
  })

  it('prefers an available healthy GA4 source over stale Metrica, without merging both', () => {
    const sources = [
      connection('metrica', 'yandex_metrica', 'degraded'),
      connection('ga', 'google-analytics'),
    ]
    expect(
      siteTrafficForPeriod(sources, [record('metrica', 40), record('ga', 80)], period).visits,
    ).toBe(80)
  })
})
