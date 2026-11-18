/**
 * The paid funnel stage counts completed deals with verified linked payments, not rubles.
 * If verified money exists but there is no reliable deal↔payment reconciliation, zero
 * must not be presented as "zero paid deals". Keep it unknown until linking is resolved.
 */
export function paidCompletedStageValue(input: {
  linkedCompletedPaid: number
  verifiedPaidRevenue: number | null
  unmatchedVerifiedPayments: number
}): number | null {
  if (input.unmatchedVerifiedPayments > 0) return null
  // Without a verified money total, an empty linked count is not proof of zero paid deals.
  if (input.linkedCompletedPaid === 0 && (input.verifiedPaidRevenue === null || input.verifiedPaidRevenue > 0)) return null
  return input.linkedCompletedPaid
}


/**
 * Mean confirmed incoming payment, counted per authoritative resolved payment
 * record. This is NOT the average paid completed deal: it needs no deal link,
 * and instalments are separate payments. The resolver has already enforced
 * source authority and within-cluster deduplication rules. The caller also
 * refuses averages when independent unmatched sources might contain duplicates.
 *
 * One unknown/unsafe amount or unconverted foreign-currency payment makes
 * the entire average unknown instead of silently shrinking numerator/denominator.
 */
export function averageVerifiedIncomingPayment(
  payments: readonly { amountBase: number | null }[],
  hasIncompletePaymentEvidence = false,
): number | null {
  if (hasIncompletePaymentEvidence || payments.length === 0) return null
  let sum = 0
  for (const payment of payments) {
    const amount = payment.amountBase
    if (amount === null || !Number.isSafeInteger(amount) || amount < 0) return null
    sum += amount
    if (!Number.isSafeInteger(sum)) return null
  }
  return Math.round(sum / payments.length)
}

/**
 * Mean verified incoming amount for *paid completed deals*, not the workspace's
 * total receipts divided by unrelated completed-deal counts.
 *
 * Resolve already selects authoritative/deduplicated linked payments; callers
 * must pass only completed outcomes and the canonical half-open period predicate.
 * Unlinked payments never enter the numerator. A missing or unsafe linked amount
 * makes the result unknown instead of fabricating a smaller average.
 * The caller must also flag linked verified payments excluded due to an unconverted currency.
 */
export function averageVerifiedPaidCompleted(
  outcomes: readonly { payments: readonly { amountBase: number | null; record: { occurredAt: string } }[] }[],
  inPeriod: (occurredAt: string) => boolean,
  hasUnconvertedLinkedPayments = false,
): number | null {
  if (hasUnconvertedLinkedPayments) return null
  let paidDeals = 0
  let total = 0
  for (const outcome of outcomes) {
    let paidThisPeriod = false
    for (const payment of outcome.payments) {
      if (!inPeriod(payment.record.occurredAt)) continue
      paidThisPeriod = true
      if (payment.amountBase === null || !Number.isSafeInteger(payment.amountBase) || payment.amountBase < 0)
        return null
      total += payment.amountBase
      if (!Number.isSafeInteger(total)) return null
    }
    if (paidThisPeriod) paidDeals += 1
  }
  return paidDeals ? Math.round(total / paidDeals) : null
}
