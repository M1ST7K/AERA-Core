import {
  PINNABLE_KPI_METRIC_KEYS,
  PINNED_KPI_LIMITS,
  type DashboardLayout,
  type MetricResult,
  type MetricUnavailableReason,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Analysis, MetricKey } from '@aera/metrics'
import { selectHomeKpis, type WorkspaceAnalysis } from './index'

/**
 * Reasons that say the workspace cannot produce a metric at all. A pinned KPI with one of them
 * is dropped; any other unavailable reason (first sync, too little data) keeps the slot and
 * renders as unknown, never as 0.
 */
const STRUCTURALLY_UNAVAILABLE: ReadonlySet<MetricUnavailableReason> = new Set([
  'SOURCE_NOT_CONNECTED',
  'CAPABILITY_MISSING',
  'SPEND_SOURCE_NOT_CONNECTED',
])

const pinnable = new Set<string>(PINNABLE_KPI_METRIC_KEYS)

export type KpiDropReason = 'NOT_PINNABLE' | 'DUPLICATE' | 'UNAVAILABLE' | 'OVER_LIMIT'

export type ResolvedKpis = {
  /** `pinned`: the user's stored choice decides; `auto`: no choice, `selectHomeKpis` decides. */
  mode: 'auto' | 'pinned'
  /** Keys as stored in the user's layout; empty in auto mode. */
  pinned: string[]
  /** Keys to render, in order. */
  keys: MetricKey[]
  /** Keys from `keys` that came from the automatic selection to reach the minimum. */
  filled: MetricKey[]
  dropped: Array<{ key: string; reason: KpiDropReason }>
}

/** The stored KPI choice of a layout; `null` means the user has not chosen (auto). */
export function pinnedKpiKeys(layout: DashboardLayout | undefined): string[] | null {
  const strip = layout?.widgets.find((w) => w.type === 'kpi_strip')
  const keys = strip?.config['metricKeys']
  if (!Array.isArray(keys)) return null
  const strings = keys.filter((key): key is string => typeof key === 'string')
  return strings.length > 0 ? strings : null
}

export function structurallyUnavailable(metric: MetricResult | undefined): boolean {
  return (
    !metric ||
    (metric.availability === 'unavailable' &&
      metric.unavailableReason !== undefined &&
      STRUCTURALLY_UNAVAILABLE.has(metric.unavailableReason))
  )
}

/**
 * Turns a stored KPI preference into the keys shown on the dashboard and in Telegram. Legacy
 * layouts may hold 2–6 keys: unavailable ones are dropped, more than the maximum keeps the
 * first ones, fewer than the minimum is filled from the automatic selection. Deterministic for
 * the same layout and analysis.
 */
export function resolveKpis(
  analysis: Pick<WorkspaceAnalysis, 'connections'> & { current: Pick<Analysis, 'metrics'> },
  pinned: readonly string[] | null,
): ResolvedKpis {
  const auto = selectHomeKpis(analysis.connections)
  if (pinned === null) return { mode: 'auto', pinned: [], keys: auto, filled: [], dropped: [] }

  const metrics = analysis.current.metrics as Record<string, MetricResult | undefined>
  const dropped: ResolvedKpis['dropped'] = []
  const kept: MetricKey[] = []
  for (const key of pinned) {
    if (!pinnable.has(key)) dropped.push({ key, reason: 'NOT_PINNABLE' })
    else if ((kept as string[]).includes(key)) dropped.push({ key, reason: 'DUPLICATE' })
    else if (structurallyUnavailable(metrics[key])) dropped.push({ key, reason: 'UNAVAILABLE' })
    else if (kept.length >= PINNED_KPI_LIMITS.max) dropped.push({ key, reason: 'OVER_LIMIT' })
    else kept.push(key as MetricKey)
  }

  const filled: MetricKey[] = []
  for (const key of auto) {
    if (kept.length + filled.length >= PINNED_KPI_LIMITS.min) break
    if (!kept.includes(key)) filled.push(key)
  }
  return { mode: 'pinned', pinned: [...pinned], keys: [...kept, ...filled], filled, dropped }
}

/** The KPI preference of one user, read from that user's overview layout. */
export async function resolveUserKpis(
  repo: Pick<WorkspaceRepository, 'getDashboardLayout'>,
  userId: string | null | undefined,
  analysis: Parameters<typeof resolveKpis>[0],
): Promise<ResolvedKpis> {
  const layout = userId ? await repo.getDashboardLayout(userId, 'overview') : undefined
  return resolveKpis(analysis, pinnedKpiKeys(layout))
}
