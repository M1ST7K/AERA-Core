import { createHash } from 'node:crypto'
import type {
  AggregateEvidenceItemDto,
  ConflictEvidenceItemDto,
  ConnectionHealthEvidenceItemDto,
  DataQualityEvidenceItemDto,
  EvidenceItemDto,
  EvidenceKindDto,
  EvidenceRefDto,
  MetricEvidenceItemDto,
  SignalDto,
  SignalsDto,
} from '@aera/contracts/signals'
import type { Connection, MetricResult, Period, TrustClass } from '@aera/domain'
import type { Insight } from '@aera/insights'
import type { Analysis } from '@aera/metrics'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { issueDto, metricDto } from './present'

export const SIGNAL_EVIDENCE_RESOLVER_VERSION = 1

type JsonPrimitive = string | number | boolean | null
type CanonicalJson = JsonPrimitive | CanonicalJson[] | { [key: string]: CanonicalJson }

function canonicalize(value: unknown): CanonicalJson {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (Array.isArray(value)) {
    const items = value.map(canonicalize)
    return items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  }
  if (typeof value === 'object') {
    const result: Record<string, CanonicalJson> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key]
      if (item !== undefined) result[key] = canonicalize(item)
    }
    return result
  }
  return String(value)
}

/** Canonical JSON for evidence ids. Evidence arrays are sets in the V2.1 contracts. */
export function canonicalEvidenceJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

/** Workspace-scoped content address. The workspace id participates in the digest, not the DTO. */
export function contentAddressedEvidenceId(workspaceId: string, value: unknown): string {
  const digest = createHash('sha256')
    .update(canonicalEvidenceJson({ workspaceId, evidence: value }))
    .digest('hex')
  return `ev_${digest}`
}

type Registry = Map<string, EvidenceItemDto>

type RefInput = {
  kind: EvidenceKindDto
  asOf: string
  version: number
  period: Period
  comparisonPeriod: Period | null
}

function registerEvidence<T extends EvidenceItemDto>(
  workspaceId: string,
  registry: Registry,
  refInput: RefInput,
  payload: Omit<T, 'ref'>,
): EvidenceRefDto {
  const id = contentAddressedEvidenceId(workspaceId, { ...refInput, ...payload })
  const ref: EvidenceRefDto = { id, ...refInput }
  registry.set(id, { ...payload, ref } as T)
  return ref
}

function lastSyncOf(connection: Connection): string | null {
  const candidates = [
    connection.health.lastIncrementalSyncAt,
    connection.health.lastWebhookAt,
    connection.health.lastApiSuccessAt,
  ].filter((value): value is string => value !== undefined)
  return candidates.sort().at(-1) ?? null
}

function freshnessSeconds(lastSyncAt: string | null, asOf: string): number | null {
  if (!lastSyncAt) return null
  return Math.max(0, Math.round((Date.parse(asOf) - Date.parse(lastSyncAt)) / 1000))
}

function conflictCount(analysis: Analysis): number {
  return analysis.resolution.conflicts
    .filter((conflict) => conflict.concept === 'outcome_state')
    .filter((conflict) => {
      const outcome = analysis.resolution.outcomes.find(
        (candidate) => candidate.cluster.id === conflict.canonicalEntityId,
      )
      return (
        outcome !== undefined &&
        outcome.cluster.occurredAt >= analysis.period.from &&
        outcome.cluster.occurredAt < analysis.period.to
      )
    }).length
}

export function buildSignalEvidenceBundle(
  workspaceId: string,
  analysis: WorkspaceAnalysis,
  generatedAt: string,
): SignalsDto {
  const registry: Registry = new Map()
  const currentMetrics = analysis.current.metrics as Record<string, MetricResult>
  const comparisonMetrics = analysis.comparison.metrics as Record<string, MetricResult>

  const metricRef = (key: string): EvidenceRefDto | null => {
    const current = currentMetrics[key]
    if (!current) return null
    return registerEvidence<MetricEvidenceItemDto>(
      workspaceId,
      registry,
      {
        kind: 'metric',
        asOf: generatedAt,
        version: current.calculationVersion,
        period: analysis.current.period,
        comparisonPeriod: analysis.comparison.period,
      },
      {
        kind: 'metric',
        metricKey: key,
        metric: metricDto(current, comparisonMetrics[key]),
      },
    )
  }

  const aggregateRef = (input: {
    key: string
    scope: AggregateEvidenceItemDto['scope']
    current: number | null
    comparison: number | null
    unit: AggregateEvidenceItemDto['unit']
    trust: TrustClass
    note?: string
  }): EvidenceRefDto =>
    registerEvidence<AggregateEvidenceItemDto>(
      workspaceId,
      registry,
      {
        kind: 'aggregate',
        asOf: generatedAt,
        version: SIGNAL_EVIDENCE_RESOLVER_VERSION,
        period: analysis.current.period,
        comparisonPeriod: analysis.comparison.period,
      },
      { kind: 'aggregate', ...input },
    )

  const connectionRef = (connection: Connection): EvidenceRefDto => {
    const lastSyncAt = lastSyncOf(connection)
    return registerEvidence<ConnectionHealthEvidenceItemDto>(
      workspaceId,
      registry,
      {
        kind: 'connection_health',
        asOf: generatedAt,
        version: SIGNAL_EVIDENCE_RESOLVER_VERSION,
        period: analysis.current.period,
        comparisonPeriod: analysis.comparison.period,
      },
      {
        kind: 'connection_health',
        connectionId: connection.id,
        displayName: connection.displayName,
        status: connection.health.status,
        lastSyncAt,
        lastWebhookAt: connection.health.lastWebhookAt ?? null,
        freshnessSeconds: freshnessSeconds(lastSyncAt, generatedAt),
      },
    )
  }

  const dataQualityRef = (
    issue: WorkspaceAnalysis['dataQuality']['issues'][number],
  ): EvidenceRefDto =>
    registerEvidence<DataQualityEvidenceItemDto>(
      workspaceId,
      registry,
      {
        kind: 'data_quality',
        asOf: generatedAt,
        version: SIGNAL_EVIDENCE_RESOLVER_VERSION,
        period: analysis.current.period,
        comparisonPeriod: analysis.comparison.period,
      },
      { kind: 'data_quality', issue: issueDto(issue) },
    )

  const conflictRef = (): EvidenceRefDto =>
    registerEvidence<ConflictEvidenceItemDto>(
      workspaceId,
      registry,
      {
        kind: 'conflict',
        asOf: generatedAt,
        version: SIGNAL_EVIDENCE_RESOLVER_VERSION,
        period: analysis.current.period,
        comparisonPeriod: analysis.comparison.period,
      },
      {
        kind: 'conflict',
        concept: 'outcome_state',
        currentCount: conflictCount(analysis.current),
        comparisonCount: conflictCount(analysis.comparison),
      },
    )

  const adapt = (insight: Insight): SignalDto => {
    const refs: EvidenceRefDto[] = []
    let expected = 0
    const add = (ref: EvidenceRefDto | null) => {
      expected += 1
      if (ref) refs.push(ref)
    }

    switch (insight.type) {
      case 'REVENUE_DROP':
      case 'LEAD_TO_OUTCOME_DROP':
      case 'OUTCOME_COMPLETION_DROP':
      case 'CANCELLATION_SPIKE':
      case 'COMPLETED_OUTCOMES_DROP':
      case 'NEW_INTENTS_DROP':
      case 'AVERAGE_VALUE_DROP': {
        add(metricRef(insight.evidence[0]?.metricKey ?? ''))
        break
      }
      case 'SOURCE_QUALITY_GAP': {
        const channel = insight.affected.find((item) => item.kind === 'channel')?.id
        const row = channel ? analysis.current.sources.find((item) => item.channel === channel) : null
        add(
          row
            ? aggregateRef({
                key: 'channel_lead_to_completed_rate',
                scope: { kind: 'channel', id: row.channel },
                current: row.leadToCompletedRate,
                comparison: analysis.current.metrics.lead_to_completed_rate.value,
                unit: 'ratio',
                trust: insight.trust,
                note: 'channel_vs_workspace',
              })
            : null,
        )
        add(
          row
            ? aggregateRef({
                key: 'channel_intents',
                scope: { kind: 'channel', id: row.channel },
                current: row.intents,
                comparison: null,
                unit: 'count',
                trust: insight.trust,
              })
            : null,
        )
        add(metricRef('revenue_attribution_coverage'))
        break
      }
      case 'ATTRIBUTION_COVERAGE_LOW': {
        add(metricRef('revenue_attribution_coverage'))
        const unattributed = analysis.current.sources.find((row) => !row.attributed)
        add(
          unattributed
            ? aggregateRef({
                key: 'unattributed_verified_revenue',
                scope: { kind: 'workspace', id: null },
                current: unattributed.verifiedRevenue,
                comparison: null,
                unit: 'money',
                trust: insight.trust,
              })
            : null,
        )
        break
      }
      case 'CONNECTION_STALE': {
        const ids = insight.affected
          .filter((item) => item.kind === 'connection')
          .map((item) => item.id)
          .sort()
        if (ids.length === 0) expected = 1
        for (const id of ids) {
          const connection = analysis.connections.find((item) => item.id === id)
          add(connection ? connectionRef(connection) : null)
        }
        break
      }
      case 'SCHEMA_MAPPING_BROKEN': {
        const issues = analysis.dataQuality.issues
          .filter((issue) => issue.section === 'schema_drift' || issue.section === 'mapping')
          .sort((a, b) => a.id.localeCompare(b.id))
          .slice(0, 5)
        const targetCount = Math.max(1, insight.evidence.length)
        expected += Math.max(0, targetCount - issues.length)
        for (const issue of issues) add(dataQualityRef(issue))
        break
      }
      case 'UNMATCHED_PAYMENT_SPIKE': {
        add(
          aggregateRef({
            key: 'unmatched_payments',
            scope: { kind: 'workspace', id: null },
            current: analysis.current.unmatchedPaymentCount,
            comparison: analysis.comparison.unmatchedPaymentCount,
            unit: 'count',
            trust: insight.trust,
          }),
        )
        break
      }
      case 'CROSS_SOURCE_CONFLICT_SPIKE': {
        add(conflictRef())
        break
      }
      default: {
        expected = Math.max(1, insight.evidence.length)
      }
    }

    const evidenceState: SignalDto['evidenceState'] =
      refs.length === 0 ? 'unavailable' : refs.length < expected ? 'partial' : 'available'

    return {
      id: insight.id,
      type: insight.type,
      severity: insight.severity,
      trust: insight.trust,
      titleKey: insight.titleKey,
      params: insight.params,
      magnitude: insight.magnitude,
      period: insight.period,
      comparisonPeriod: insight.comparisonPeriod,
      affected: insight.affected,
      evidenceRefs: refs,
      evidenceState,
      nextView: insight.nextView,
      ruleVersion: insight.calculationVersion,
      generatedAt,
    }
  }

  return {
    period: analysis.current.period,
    comparison: analysis.comparison.period,
    generatedAt,
    signals: analysis.insights.map(adapt),
    evidence: [...registry.values()].sort((a, b) => a.ref.id.localeCompare(b.ref.id)),
  }
}
