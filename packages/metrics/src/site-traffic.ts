import { isInPeriod, type CanonicalRecord, type Connection, type Period } from '@aera/domain'

export type SiteTraffic = {
  /** Exactly one source, so connecting both GA4 and Metrica never doubles visits. */
  connection: Connection | null
  /** Its daily/source-granular records inside the requested period. */
  records: CanonicalRecord[]
  /** A null value means that no usable site traffic source has reported any visits. */
  visits: number | null
}

/**
 * Deterministic fallback for traffic statistics without first-party event tracking.
 * Only canonical, tenant-bound read-only reports from recognized analytics presets count.
 * Advertising reports with clicks/impressions/spend are never visitor statistics.
 */
export function siteTrafficForPeriod(
  connections: readonly Connection[],
  records: readonly CanonicalRecord[],
  period: Period,
): SiteTraffic {
  const supported = (connection: Connection) =>
    // The persisted REST provider identity is 'rest-api', not the shorthand 'rest'.
    connection.providerKey === 'rest-api' &&
    connection.health.status !== 'disconnected' &&
    (connection.config?.['template'] === 'yandex_metrica' ||
      connection.config?.['template'] === 'google-analytics')
  const candidates = connections.filter(supported).sort((a, b) => {
    // Prefer a healthy source, then Metrica; do not add independent analytics counters.
    const healthRank = (c: Connection) => (c.health.status === 'healthy' ? 0 : 1)
    return (
      healthRank(a) - healthRank(b) ||
      Number(b.config?.['template'] === 'yandex_metrica') -
        Number(a.config?.['template'] === 'yandex_metrica') ||
      a.id.localeCompare(b.id)
    )
  })
  let historicalConnection: Connection | null = null
  // Prefer a source with actual reporting rows in the requested period. A previously
  // synchronized but currently empty source must not mask another authorized source
  // with real visits; picking a historical source first previously returned a false zero.
  for (const connection of candidates) {
    const all = records.filter(
      (record) =>
        !record.deleted &&
        record.connectionId === connection.id &&
        record.canonicalType === 'marketing_performance' &&
        record.attributes.spend === undefined &&
        typeof record.attributes.sessions === 'number' &&
        Number.isSafeInteger(record.attributes.sessions) &&
        record.attributes.sessions >= 0,
    )
    if (!all.length) continue
    historicalConnection ??= connection
    const current = all.filter((record) => isInPeriod(record.occurredAt, period))
    if (!current.length) continue
    return {
      connection,
      records: current,
      visits: current.reduce((sum, record) => sum + record.attributes.sessions!, 0),
    }
  }
  // Old traffic rows prove only past observations, not that the provider covered this
  // requested period. An absent report must never be converted into a measured zero.
  // Keep the historical source for honest provenance, but mark visits unavailable.
  // Even a connection with no usable rows is an identified analytics source.
  // Preserve its identity so missing first-read is reported as unavailable data,
  // not misleadingly as a missing analytics capability.
  return { connection: historicalConnection ?? candidates[0] ?? null, records: [], visits: null }
}
