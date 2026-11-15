import {
  DATA_QUALITY_SEVERITIES,
  coverageLevel,
  isConnectionDegrading,
  isEventOnlyConnection,
  lastDataAt,
  type Connection,
  type DataQualityIssue,
  type DataQualitySection,
  type DataQualitySeverity,
} from '@aera/domain'
import { STALE_AFTER_SECONDS, type Analysis } from '@aera/metrics'

const DEGRADING_SEVERITIES: ReadonlySet<DataQualitySeverity> = new Set(['critical', 'high'])

/** Only present problems from live sources. Historical issues remain in tenant storage for
 * audit and may be examined with the original disconnected connection, but must never
 * poison present metrics, quality screens, insights or notification sweeps.
 * Orphaned issue IDs are also not proof of a live connection.
 */
export function currentDataQualityIssues(
  issues: readonly DataQualityIssue[],
  connections: readonly Connection[],
): DataQualityIssue[] {
  const active = new Set(connections.filter((c) => c.health.status !== 'disconnected').map((c) => c.id))
  return issues.filter((issue) => !issue.connectionId || active.has(issue.connectionId))
}

/** Metrics explicitly degraded by open high/critical issues (e.g. a mapped field disappeared). */
export function degradedMetricKeys(issues: readonly DataQualityIssue[]): Set<string> {
  return new Set(
    issues.filter((i) => DEGRADING_SEVERITIES.has(i.severity)).flatMap((i) => i.affectedMetrics),
  )
}

/**
 * Connections as the metrics may use them: a capability whose resource the account has switched
 * off (open RESOURCE_UNAVAILABLE issue) is not offered, so its metrics are unknown, not zero.
 */
export function withAvailableCapabilities(
  connections: readonly Connection[],
  issues: readonly DataQualityIssue[],
): Connection[] {
  const off = new Map<string, Set<string>>()
  for (const issue of issues) {
    const capability = issue.messageParams['capability']
    if (issue.code !== 'RESOURCE_UNAVAILABLE' || !issue.connectionId) continue
    if (typeof capability !== 'string') continue
    const set = off.get(issue.connectionId) ?? new Set<string>()
    set.add(capability)
    off.set(issue.connectionId, set)
  }
  return connections.map((c) => {
    const disabled = off.get(c.id)
    if (!disabled) return c
    const capabilities: Record<string, unknown> = { ...c.capabilities }
    for (const key of disabled)
      if (typeof capabilities[key] === 'boolean') capabilities[key] = false
    return { ...c, capabilities: capabilities as Connection['capabilities'] }
  })
}

export type DataQualityReport = {
  issues: DataQualityIssue[]
  bySeverity: Record<DataQualitySeverity, number>
  bySection: Partial<Record<DataQualitySection, number>>
}

type DerivedInput = {
  workspaceId: string
  connections: Connection[]
  analysis: Analysis
  now: Date
}

/**
 * Combines persisted pipeline issues with issues derived from the current analysis.
 * Derived issues are recomputed each time, so they disappear once the cause is fixed.
 */
export function buildDataQualityReport(
  persisted: readonly DataQualityIssue[],
  input: DerivedInput,
): DataQualityReport {
  const at = input.now.toISOString()
  const derived: DataQualityIssue[] = []
  const add = (
    issue: Omit<DataQualityIssue, 'workspaceId' | 'firstSeenAt' | 'lastSeenAt' | 'occurrences'>,
  ) =>
    derived.push({
      ...issue,
      workspaceId: input.workspaceId,
      firstSeenAt: at,
      lastSeenAt: at,
      occurrences: 1,
    })

  for (const c of input.connections) {
    // A form or call webhook that has been quiet is not stale data: nothing to sync, no issue.
    if (isEventOnlyConnection(c)) continue
    const last = lastDataAt(c.health)
    const lagSeconds = last ? Math.round((input.now.getTime() - Date.parse(last)) / 1000) : null
    if (c.health.status === 'disconnected' || isConnectionDegrading(c.health.status)) continue
    if (lagSeconds !== null && lagSeconds > STALE_AFTER_SECONDS) {
      add({
        id: `derived:stale:${c.id}`,
        section: 'freshness',
        code: 'DATA_STALE',
        severity: 'high',
        connectionId: c.id,
        affectedMetrics: [],
        messageKey: 'dq.stale',
        messageParams: { connection: c.displayName, minutes: Math.round(lagSeconds / 60) },
        recommendedActionKey: 'dq.action.syncNow',
      })
    }
  }

  const { metrics, resolution } = input.analysis
  const coverage = metrics.revenue_attribution_coverage
  if (coverage.value !== null) {
    const level = coverageLevel(coverage.value)
    if (level !== 'normal') {
      add({
        id: 'derived:attribution-coverage',
        section: 'attribution_coverage',
        code: 'ATTRIBUTION_INSUFFICIENT',
        severity: level === 'insufficient' ? 'high' : 'medium',
        affectedMetrics: ['attributed_verified_revenue'],
        messageKey: 'dq.attributionCoverageLow',
        messageParams: { percent: Math.round(coverage.value * 100) },
        recommendedActionKey: 'dq.action.passLeadId',
      })
    }
  }

  if (input.analysis.unmatchedPaymentCount > 0) {
    add({
      id: 'derived:unmatched-payments',
      section: 'unmatched_entities',
      code: 'IDENTITY_UNRESOLVED',
      severity: 'low',
      affectedMetrics: ['attributed_verified_revenue', 'avg_verified_revenue_per_completed'],
      messageKey: 'dq.unmatchedPayments',
      messageParams: { count: input.analysis.unmatchedPaymentCount },
      recommendedActionKey: 'dq.action.configureLinkRule',
    })
  }

  const mismatches = resolution.currencyMismatches.filter(
    (r) => r.occurredAt >= input.analysis.period.from && r.occurredAt < input.analysis.period.to,
  )
  if (mismatches.length > 0) {
    const currencies = [
      ...new Set(mismatches.map((r) => r.attributes.amount?.currency ?? '?')),
    ].join(', ')
    add({
      id: 'derived:currency',
      section: 'invalid_currency',
      code: 'CURRENCY_MISMATCH',
      severity: 'high',
      affectedMetrics: ['verified_paid_revenue', 'net_verified_revenue'],
      messageKey: 'dq.currencyMismatch',
      messageParams: { count: mismatches.length, currencies },
      recommendedActionKey: 'dq.action.configureCurrency',
    })
  }

  const conflictsByConcept = new Map<string, number>()
  for (const conflict of resolution.conflicts)
    conflictsByConcept.set(conflict.concept, (conflictsByConcept.get(conflict.concept) ?? 0) + 1)
  for (const [concept, count] of conflictsByConcept) {
    add({
      id: `derived:conflict:${concept}`,
      section: 'cross_source_conflicts',
      code: 'VALIDATION_FAILED',
      severity: concept === 'expected_vs_paid' ? 'info' : 'medium',
      affectedMetrics: concept === 'expected_vs_paid' ? [] : ['completed_outcomes'],
      messageKey: `dq.conflict.${concept}`,
      messageParams: { count },
      recommendedActionKey:
        concept === 'expected_vs_paid' ? 'dq.action.none' : 'dq.action.reviewAuthority',
    })
  }

  const issues = [...currentDataQualityIssues(persisted, input.connections), ...derived].sort(
    (a, b) =>
      DATA_QUALITY_SEVERITIES.indexOf(a.severity) - DATA_QUALITY_SEVERITIES.indexOf(b.severity) ||
      b.lastSeenAt.localeCompare(a.lastSeenAt),
  )
  const bySeverity = Object.fromEntries(DATA_QUALITY_SEVERITIES.map((s) => [s, 0])) as Record<
    DataQualitySeverity,
    number
  >
  const bySection: Partial<Record<DataQualitySection, number>> = {}
  for (const issue of issues) {
    bySeverity[issue.severity] += 1
    bySection[issue.section] = (bySection[issue.section] ?? 0) + 1
  }
  return { issues, bySeverity, bySection }
}
