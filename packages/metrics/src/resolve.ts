import type { Attribution, AttributionIndex } from '@aera/attribution'
import {
  isMaterialDifference,
  pickAuthoritative,
  type CanonicalRecord,
  type Conflict,
  type Money,
  type OutcomeState,
  type SourceAuthorityPolicy,
  type Workspace,
} from '@aera/domain'
import type { IdentityGraph, OutcomeCluster } from '@aera/identity'

export type ResolvedPayment = {
  record: CanonicalRecord
  clusterId: string | null
  /** Base-currency minor units, or null when not convertible (never silently combined). */
  amountBase: number | null
  attribution: Attribution | undefined
}

export type ResolvedOutcome = {
  cluster: OutcomeCluster
  state: OutcomeState
  stateConnectionId: string | null
  expectedValueBase: number | null
  expectedValueConnectionId: string | null
  payments: ResolvedPayment[]
  refunds: ResolvedPayment[]
  attribution: Attribution | undefined
}

export type Resolution = {
  outcomes: ResolvedOutcome[]
  /** Only payments that count: authoritative source, confirmed, not reversed, deduplicated. */
  payments: ResolvedPayment[]
  refunds: ResolvedPayment[]
  currencyMismatches: CanonicalRecord[]
  conflicts: Conflict[]
}

/**
 * MVP: one accounting currency per workspace. Foreign-currency amounts are not convertible
 * until a verified conversion source exists, so they return null and are reported instead.
 */
export function toBaseAmount(money: Money | undefined, baseCurrency: string): number | null {
  if (!money) return null
  return money.currency === baseCurrency ? money.amountMinor : null
}

/**
 * Resolve every outcome cluster to one authoritative state/value and a deduplicated payment set.
 * Payments come only from sources authoritative for paid revenue; when several authoritative
 * sources report payments for the same outcome, only the highest-ranked source counts.
 */
export function resolve(
  workspace: Workspace,
  policy: SourceAuthorityPolicy,
  graph: IdentityGraph,
  attribution: AttributionIndex,
  now: Date,
): Resolution {
  const base = workspace.baseCurrency
  const paidOrder = policy.order.paid_revenue
  const currencyMismatches: CanonicalRecord[] = []
  const conflicts: Conflict[] = []
  const resolvedAt = now.toISOString()

  const eligiblePayment = (r: CanonicalRecord) =>
    r.canonicalType === 'payment' &&
    !r.deleted &&
    r.attributes.confirmed === true &&
    paidOrder.includes(r.connectionId)

  const toResolved = (
    record: CanonicalRecord,
    clusterId: string | null,
  ): ResolvedPayment | null => {
    const amount = record.attributes.amount
    const amountBase = amount ? toBaseAmount(amount, base) : null
    if (amount && amountBase === null) {
      currencyMismatches.push(record)
      return null
    }
    return {
      record,
      clusterId,
      amountBase,
      attribution: clusterId ? attribution.byCluster.get(clusterId) : undefined,
    }
  }

  const outcomes: ResolvedOutcome[] = []
  const payments: ResolvedPayment[] = []
  const refunds: ResolvedPayment[] = []

  for (const cluster of graph.clusters) {
    const known = cluster.members.filter((m) => m.state && m.state !== 'unknown')
    const stateWinner = pickAuthoritative(policy, 'outcome_state', known)
    const state: OutcomeState = stateWinner?.state ?? 'unknown'

    const valued = cluster.members.filter((m) => m.attributes.expectedValue)
    const valueWinner = pickAuthoritative(policy, 'expected_value', valued)
    const expectedValueBase = valueWinner
      ? toBaseAmount(valueWinner.attributes.expectedValue, base)
      : null

    const clusterPayments = cluster.paymentIds
      .map((id) => graph.records.get(id)!)
      .filter(eligiblePayment)
    const bestConnection = clusterPayments
      .map((p) => p.connectionId)
      .sort((a, b) => paidOrder.indexOf(a) - paidOrder.indexOf(b))[0]
    const counted = clusterPayments.filter((p) => p.connectionId === bestConnection)
    const inc = counted
      .filter((p) => p.attributes.direction === 'incoming')
      .map((p) => toResolved(p, cluster.id))
      .filter(nonNull)
    const ref = counted
      .filter((p) => p.attributes.direction === 'refund')
      .map((p) => toResolved(p, cluster.id))
      .filter(nonNull)
    payments.push(...inc)
    refunds.push(...ref)

    outcomes.push({
      cluster,
      state,
      stateConnectionId: stateWinner?.connectionId ?? null,
      expectedValueBase,
      expectedValueConnectionId: valueWinner?.connectionId ?? null,
      payments: inc,
      refunds: ref,
      attribution: attribution.byCluster.get(cluster.id),
    })

    // Blueprint §20: record material conflicts; never collapse them into one "revenue".
    const distinctStates = new Map(known.map((m) => [m.connectionId, m.state!]))
    if (new Set(distinctStates.values()).size > 1 && stateWinner) {
      const other = known.find((m) => m.state !== stateWinner.state)!
      conflicts.push({
        concept: 'outcome_state',
        canonicalEntityId: cluster.id,
        sourceA: stateWinner.connectionId,
        sourceB: other.connectionId,
        valueA: stateWinner.state!,
        valueB: other.state!,
        resolutionPolicy: 'authority',
        resolvedValue: stateWinner.state!,
        reason: 'authority.outcome_state',
        resolvedAt,
      })
    }
    // An unreported payment amount cannot establish a valid expected-vs-paid conflict.
    const paidSum = inc.every((payment) =>
      payment.amountBase !== null && Number.isSafeInteger(payment.amountBase),
    ) ? inc.reduce((total, payment) => total + payment.amountBase!, 0) : null
    const paidTotal = paidSum !== null && Number.isSafeInteger(paidSum) ? paidSum : null
    if (
      valueWinner &&
      expectedValueBase !== null &&
      paidTotal !== null &&
      inc.length > 0 &&
      isMaterialDifference(expectedValueBase, paidTotal)
    ) {
      conflicts.push({
        concept: 'expected_vs_paid',
        canonicalEntityId: cluster.id,
        sourceA: valueWinner.connectionId,
        sourceB: inc[0]!.record.connectionId,
        valueA: expectedValueBase,
        valueB: paidTotal,
        resolutionPolicy: 'kept_separate',
        resolvedValue: null,
        reason: 'expected_and_verified_are_distinct_facts',
        resolvedAt,
      })
    }
  }

  for (const id of graph.unmatchedPaymentIds) {
    const record = graph.records.get(id)!
    if (!eligiblePayment(record)) continue
    const resolved = toResolved(record, null)
    if (!resolved) continue
    if (record.attributes.direction === 'refund') refunds.push(resolved)
    else payments.push(resolved)
  }

  return { outcomes, payments, refunds, currencyMismatches, conflicts }
}

function nonNull<T>(value: T | null): value is T {
  return value !== null
}
