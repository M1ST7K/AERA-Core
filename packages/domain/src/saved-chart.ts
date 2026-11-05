/**
 * A chart a user saved from an answer («Сохранить в дашборд»). The spec is a live query over
 * canonical metrics, not a snapshot: numbers are recomputed on read. A spec never changes after
 * it is saved; a different chart is a new save. Specs hold only enumerations and ids, no PII.
 */

export const SAVED_CHART_SPEC_VERSION = 1 as const
export const SAVED_CHART_GROUPS = ['day', 'week', 'month', 'channel', 'connection'] as const
export const SAVED_CHART_TYPES = ['line', 'bar'] as const
export const SAVED_CHART_PERIODS = [7, 14, 30, 90] as const
export const SAVED_CHART_ORIGINS = ['ask_aera', 'explorer'] as const
/** Per workspace, so a runaway client cannot fill storage. */
export const SAVED_CHART_LIMIT = 100

export type SavedChartGroup = (typeof SAVED_CHART_GROUPS)[number]
export type SavedChartType = (typeof SAVED_CHART_TYPES)[number]
export type SavedChartPeriod = (typeof SAVED_CHART_PERIODS)[number]
export type SavedChartOrigin = (typeof SAVED_CHART_ORIGINS)[number]

export type SavedChartSpec = {
  specVersion: typeof SAVED_CHART_SPEC_VERSION
  metricKey: string
  groupBy: SavedChartGroup
  periodDays: SavedChartPeriod
  chart: SavedChartType
  filter: { connectionId: string | null; channel: string | null }
}

export type SavedChart = {
  id: string
  workspaceId: string
  ownerUserId: string
  title: string
  visibility: 'personal' | 'shared'
  origin: SavedChartOrigin
  spec: SavedChartSpec
  /** sha256 of the canonical spec; the same spec saved twice by one owner is one chart. */
  specHash: string
  createdAt: string
}

export type SavedChartSpecError =
  'specVersion' | 'metricKey' | 'groupBy' | 'periodDays' | 'chart' | 'filter'

const ID = /^[A-Za-z0-9_-]{1,80}$/
// Channel keys are UTM «source / medium» labels; same bound as the explorer's channel filter.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f]/

const oneOf = <T>(values: readonly T[], value: unknown): value is T =>
  (values as readonly unknown[]).includes(value)

/**
 * Strict parse: unknown fields are rejected, so free text (names, phones, notes) cannot ride
 * along inside a spec. `isMetric` is passed in so the domain does not depend on metrics.
 */
export function parseSavedChartSpec(
  value: unknown,
  isMetric: (key: string) => boolean,
): { spec: SavedChartSpec } | { error: SavedChartSpecError } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'specVersion' }
  const raw = value as Record<string, unknown>
  const allowed = new Set(['specVersion', 'metricKey', 'groupBy', 'periodDays', 'chart', 'filter'])
  if (Object.keys(raw).some((key) => !allowed.has(key))) return { error: 'filter' }
  if (raw['specVersion'] !== SAVED_CHART_SPEC_VERSION) return { error: 'specVersion' }
  const metricKey = raw['metricKey']
  if (typeof metricKey !== 'string' || !isMetric(metricKey)) return { error: 'metricKey' }
  if (!oneOf(SAVED_CHART_GROUPS, raw['groupBy'])) return { error: 'groupBy' }
  if (!oneOf(SAVED_CHART_PERIODS, raw['periodDays'])) return { error: 'periodDays' }
  if (!oneOf(SAVED_CHART_TYPES, raw['chart'])) return { error: 'chart' }
  const filterRaw = raw['filter'] ?? {}
  if (!filterRaw || typeof filterRaw !== 'object' || Array.isArray(filterRaw))
    return { error: 'filter' }
  const filter = filterRaw as Record<string, unknown>
  if (Object.keys(filter).some((key) => key !== 'connectionId' && key !== 'channel'))
    return { error: 'filter' }
  const connectionId = filter['connectionId'] ?? null
  const channel = filter['channel'] ?? null
  if (connectionId !== null && (typeof connectionId !== 'string' || !ID.test(connectionId)))
    return { error: 'filter' }
  if (
    channel !== null &&
    (typeof channel !== 'string' ||
      channel.length === 0 ||
      channel.length > 120 ||
      CONTROL.test(channel))
  )
    return { error: 'filter' }
  return {
    spec: {
      specVersion: SAVED_CHART_SPEC_VERSION,
      metricKey,
      groupBy: raw['groupBy'],
      periodDays: raw['periodDays'],
      chart: raw['chart'],
      filter: { connectionId, channel },
    },
  }
}

/** Stable text of a spec for hashing: fixed key order, nothing else. */
export function canonicalSavedChartSpec(spec: SavedChartSpec): string {
  return JSON.stringify([
    spec.specVersion,
    spec.metricKey,
    spec.groupBy,
    spec.periodDays,
    spec.chart,
    spec.filter.connectionId,
    spec.filter.channel,
  ])
}
