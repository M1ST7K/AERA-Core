import type { PaymentDecisionKind, ReconciliationMatchStatus } from '@aera/domain'
import type { IdentityGraph } from '@aera/identity'
import type { Resolution } from './resolve'

export type ReconciliationItem = {
  paymentId: string
  outcomeId: string | null
  status: ReconciliationMatchStatus
  paymentMinor: number | null
  expectedMinor: number | null
  refund: boolean
  /** A person's answer on the payment check; null while nobody has looked at it. */
  decision: Exclude<PaymentDecisionKind, 'not_customer'> | null
}

export type ReconciliationProjection = {
  matched: number
  partial: number
  unmatched: number
  ambiguous: number
  /** Payments a person marked as not from a customer; not in items and not paid revenue. */
  excluded: number
  items: ReconciliationItem[]
}

/**
 * CRM vs paid vs refunds. Ambiguous identity never becomes a match. Amount mismatch is partial.
 */
export function projectReconciliation(
  graph: IdentityGraph,
  resolution: Resolution,
): ReconciliationProjection {
  const unmatched = new Set(graph.unmatchedPaymentIds)
  const outcomeByPayment = new Map<string, { outcomeId: string; expectedMinor: number | null }>()
  for (const outcome of resolution.outcomes) {
    for (const payment of [...outcome.payments, ...outcome.refunds]) {
      outcomeByPayment.set(payment.record.id, {
        outcomeId: outcome.cluster.id,
        expectedMinor: outcome.expectedValueBase,
      })
    }
  }
  const refundIds = new Set(resolution.refunds.map((item) => item.record.id))
  const items: ReconciliationItem[] = []

  const excluded = new Set(graph.excludedPaymentIds)
  for (const payment of graph.records.values()) {
    if (payment.canonicalType !== 'payment' || payment.deleted || excluded.has(payment.id)) continue
    const refund = refundIds.has(payment.id)
    const linked = outcomeByPayment.get(payment.id)
    const cluster = linked
      ? graph.clusters.find((candidate) => candidate.id === linked.outcomeId)
      : undefined
    const paymentMinor = payment.attributes.amount?.amountMinor ?? null
    let status: ReconciliationMatchStatus
    if (unmatched.has(payment.id) || !linked) status = 'unmatched'
    else if (cluster?.ambiguous) status = 'ambiguous'
    else if (
      paymentMinor !== null &&
      linked.expectedMinor !== null &&
      paymentMinor !== linked.expectedMinor
    )
      status = 'partial'
    else status = 'matched'
    items.push({
      paymentId: payment.id,
      outcomeId: linked?.outcomeId ?? null,
      status,
      paymentMinor,
      expectedMinor: linked?.expectedMinor ?? null,
      refund,
      decision: (graph.paymentDecisions.get(payment.id)?.kind ??
        null) as ReconciliationItem['decision'],
    })
  }

  items.sort((left, right) => left.paymentId.localeCompare(right.paymentId))
  return {
    matched: items.filter((item) => item.status === 'matched').length,
    partial: items.filter((item) => item.status === 'partial').length,
    unmatched: items.filter((item) => item.status === 'unmatched').length,
    ambiguous: items.filter((item) => item.status === 'ambiguous').length,
    excluded: excluded.size,
    items,
  }
}
