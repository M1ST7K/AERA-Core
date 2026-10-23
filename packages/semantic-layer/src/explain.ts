import { isAttributed } from '@aera/attribution'
import {
  EXPLAIN_RECORD_CAP,
  isInPeriod,
  isOutcomeBearing,
  type CanonicalRecord,
  type ExplainedRecord,
} from '@aera/domain'
import type { Analysis, ResolvedOutcome } from '@aera/metrics'

export type MetricExplanation = {
  records: ExplainedRecord[]
  truncated: boolean
  /** Machine reason when this metric has no record path, or the row cap hid the rest. */
  reason: 'METRIC_NOT_RECORD_BACKED' | 'ROW_CAP' | null
}

/**
 * Records that explain one aggregate. Paid and refunded stay on their own revenue types.
 * `net_verified_revenue` lists both sets and does not emit a blended amount.
 */
export function explainMetric(
  metricKey: string,
  analysis: Analysis,
  records: readonly CanonicalRecord[],
): MetricExplanation {
  const rows: ExplainedRecord[] = []
  const period = analysis.period
  const inPeriod = (iso: string) => isInPeriod(iso, period)
  const scoped = records.filter((record) => !record.deleted && inPeriod(record.occurredAt))
  const outcomes = analysis.resolution.outcomes.filter((outcome) =>
    inPeriod(outcome.cluster.occurredAt),
  )

  const push = (
    record: CanonicalRecord,
    contribution: ExplainedRecord['contribution'],
    revenueType: string | null,
    amountMinor: number | null,
    exclusionReason: string | null,
  ) => {
    const amount = record.attributes.amount ?? record.attributes.expectedValue
    rows.push({
      id: record.id,
      connectionId: record.connectionId,
      canonicalType: record.canonicalType,
      occurredAt: record.occurredAt,
      label: record.attributes.displayLabel ?? null,
      revenueType,
      amountMinor,
      currency: amount?.currency ?? null,
      contribution,
      exclusionReason,
      source: {
        provider: record.provenance.provider,
        providerEntityType: record.source.providerEntityType,
        providerEntityId: record.source.providerEntityId,
      },
    })
  }

  const pushRecords = (records: CanonicalRecord[], revenueType: string | null) => {
    for (const record of records) {
      if (!inPeriod(record.occurredAt)) continue
      push(record, 'included', revenueType, null, null)
    }
  }

  switch (metricKey) {
    case 'verified_paid_revenue':
      for (const payment of analysis.resolution.payments) {
        push(payment.record, 'included', 'VERIFIED_PAID_REVENUE', payment.amountBase, null)
      }
      for (const mismatch of analysis.resolution.currencyMismatches) {
        if (mismatch.attributes.direction === 'refund') continue
        push(mismatch, 'excluded', 'VERIFIED_PAID_REVENUE', null, 'CURRENCY_MISMATCH')
      }
      break
    case 'refunded_revenue':
      for (const refund of analysis.resolution.refunds) {
        push(refund.record, 'included', 'REFUNDED_REVENUE', refund.amountBase, null)
      }
      break
    case 'net_verified_revenue':
      for (const payment of analysis.resolution.payments) {
        push(payment.record, 'included', 'VERIFIED_PAID_REVENUE', payment.amountBase, null)
      }
      for (const refund of analysis.resolution.refunds) {
        push(refund.record, 'included', 'REFUNDED_REVENUE', refund.amountBase, null)
      }
      break
    case 'attributed_verified_revenue':
      for (const payment of analysis.resolution.payments) {
        if (isAttributed(payment.attribution)) {
          push(payment.record, 'included', 'ATTRIBUTED_VERIFIED_REVENUE', payment.amountBase, null)
        } else {
          push(
            payment.record,
            'excluded',
            'ATTRIBUTED_VERIFIED_REVENUE',
            payment.amountBase,
            'UNATTRIBUTED',
          )
        }
      }
      break
    case 'expected_revenue':
      for (const outcome of outcomes) pushOutcome(outcome, 'EXPECTED_REVENUE', push)
      break
    case 'committed_revenue':
      for (const outcome of outcomes.filter((item) => item.state === 'committed')) {
        pushOutcome(outcome, 'COMMITTED_REVENUE', push)
      }
      break
    case 'committed_outcomes':
      pushRecords(
        outcomes
          .filter((item) => item.state === 'committed')
          .flatMap((item) =>
            item.cluster.members.filter((member) => isOutcomeBearing(member.canonicalType)),
          ),
        null,
      )
      break
    case 'completed_outcomes':
      pushRecords(
        outcomes
          .filter((item) => item.state === 'completed')
          .flatMap((item) =>
            item.cluster.members.filter((member) => isOutcomeBearing(member.canonicalType)),
          ),
        null,
      )
      break
    case 'cancelled_outcomes':
      pushRecords(
        outcomes
          .filter((item) => item.state === 'cancelled')
          .flatMap((item) =>
            item.cluster.members.filter((member) => isOutcomeBearing(member.canonicalType)),
          ),
        null,
      )
      break
    case 'lost_outcomes':
      pushRecords(
        outcomes
          .filter((item) => item.state === 'lost')
          .flatMap((item) =>
            item.cluster.members.filter((member) => isOutcomeBearing(member.canonicalType)),
          ),
        null,
      )
      break
    case 'sessions':
      pushRecords(
        scoped.filter((record) => record.canonicalType === 'web_session'),
        null,
      )
      break
    case 'new_intents':
    case 'leads':
    case 'qualified_leads':
      pushRecords(
        scoped.filter((record) => {
          if (record.canonicalType !== 'lead') return false
          if (metricKey === 'qualified_leads') return record.state === 'qualified'
          return true
        }),
        null,
      )
      break
    case 'lead_to_completed_rate':
    case 'lead_to_committed_rate':
    case 'committed_to_completed_rate':
    case 'cancellation_rate':
      return explainMetric(numeratorKey(metricKey), analysis, records)
    default:
      return { records: [], truncated: false, reason: 'METRIC_NOT_RECORD_BACKED' }
  }

  const truncated = rows.length > EXPLAIN_RECORD_CAP
  return {
    records: rows.slice(0, EXPLAIN_RECORD_CAP),
    truncated,
    reason: truncated ? 'ROW_CAP' : null,
  }
}

function numeratorKey(metricKey: string): string {
  if (metricKey === 'committed_to_completed_rate' || metricKey === 'cancellation_rate')
    return 'completed_outcomes'
  if (metricKey === 'lead_to_committed_rate') return 'committed_outcomes'
  return 'completed_outcomes'
}

function pushOutcome(
  outcome: ResolvedOutcome,
  revenueType: string,
  push: (
    record: CanonicalRecord,
    contribution: ExplainedRecord['contribution'],
    revenueType: string | null,
    amountMinor: number | null,
    exclusionReason: string | null,
  ) => void,
): void {
  const member =
    outcome.cluster.members.find(
      (item) =>
        item.connectionId === outcome.expectedValueConnectionId && item.attributes.expectedValue,
    ) ?? outcome.cluster.members.find((item) => isOutcomeBearing(item.canonicalType))
  if (!member) return
  if (outcome.expectedValueBase === null) {
    push(member, 'excluded', revenueType, null, 'CURRENCY_OR_VALUE_UNAVAILABLE')
    return
  }
  push(member, 'included', revenueType, outcome.expectedValueBase, null)
}
