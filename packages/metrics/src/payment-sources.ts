import {
  isConnectionDegrading,
  isInPeriod,
  lastDataAt,
  type CanonicalRecord,
  type Connection,
  type Period,
} from '@aera/domain'

/**
 * Paid money per payment source, and one deduplicated total across them.
 *
 * What counts: canonical `payment` records (bank receipts, cash-register and fiscal receipts,
 * card acquiring, incoming-payment / cash-in documents of accounting and inventory systems) that
 * are confirmed, incoming, not deleted and not marked «not from a customer». Orders, shipments,
 * invoices and expected value are different canonical types or fields and never count here.
 * Refunds are never added (nor subtracted): `paid` is gross money received.
 *
 * Unknown stays unknown: a source with no payment records in the period reports `null`, and a
 * source with a payment whose amount is missing reports `null` instead of a partial sum.
 * Payments in a currency other than the workspace's are not convertible and are left out, the
 * same as the verified-revenue resolution does.
 */

/** Payments seen in two different sources within this window with equal amounts are one payment. */
export const PAYMENT_DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000

export type PaymentSourceHealth = 'ok' | 'attention'

export type PaymentSourceRow = {
  connectionId: string
  displayName: string
  category: Connection['category']
  paidMinor: number | null
  previousPaidMinor: number | null
  /** Mean amount per verified incoming payment, not revenue per completed deal. */
  averagePaymentMinor: number | null
  previousAveragePaymentMinor: number | null
  health: PaymentSourceHealth
  lastSyncAt: string | null
}

export type PaymentSourcesResult = {
  sources: PaymentSourceRow[]
  total: { paidMinor: number | null; previousPaidMinor: number | null; averagePaymentMinor: number | null; previousAveragePaymentMinor: number | null; duplicatesRemoved: number }
  daily: Array<{ date: string; paidMinor: number | null }>
}

/** A connected source that can report real payments. */
export function isPaymentSource(connection: Connection): boolean {
  return connection.capabilities.payments && connection.health.status !== 'disconnected'
}

export function paymentSourcesOf(connections: readonly Connection[]): Connection[] {
  return connections
    .filter(isPaymentSource)
    .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
}

/**
 * The source shown first when the owner has not chosen: the first connected bank-category source,
 * else the first payment-capable one, else every source together.
 */
export function defaultMainSource(connections: readonly Connection[]): string {
  const sources = paymentSourcesOf(connections)
  return (sources.find((c) => c.category === 'payments') ?? sources[0])?.id ?? 'all'
}

/** The stored choice while it is still valid (`all` or a connected payment source), else null. */
export function validStoredMainSource(
  stored: string | undefined | null,
  connections: readonly Connection[],
): string | null {
  if (stored === 'all') return 'all'
  if (typeof stored !== 'string') return null
  return paymentSourcesOf(connections).some((c) => c.id === stored) ? stored : null
}

export function resolveMainSource(
  stored: string | undefined | null,
  connections: readonly Connection[],
): { mainSource: string; isDefault: boolean } {
  const valid = validStoredMainSource(stored, connections)
  return valid === null
    ? { mainSource: defaultMainSource(connections), isDefault: true }
    : { mainSource: valid, isDefault: false }
}

type Candidate = {
  record: CanonicalRecord
  at: number
  /** null: the amount is missing, so the payment is real but its size is unknown. */
  amount: number | null
}

type Bucket = { count: number; sum: number; unknown: boolean; hasNegative: boolean }

const emptyBucket = (): Bucket => ({ count: 0, sum: 0, unknown: false, hasNegative: false })

function add(bucket: Bucket, amount: number | null): void {
  bucket.count += 1
  if (amount !== null && amount < 0) bucket.hasNegative = true
  if (amount === null || !Number.isSafeInteger(bucket.sum + amount)) bucket.unknown = true
  else bucket.sum += amount
}

const valueOf = (bucket: Bucket): number | null =>
  bucket.count === 0 || bucket.unknown ? null : bucket.sum

/**
 * Average verified incoming payment in minor units. Uses the exact same counted,
 * cross-source-deduplicated cohort as paidMinor, never completed deals/orders.
 * Missing amounts, unconverted currency, negative incoming corrections and no
 * payments make the average unknown. Rounded to the nearest minor unit.
 */
function averagePayment(bucket: Bucket, hasForeignCurrency: boolean): number | null {
  if (bucket.count === 0 || bucket.unknown || bucket.hasNegative || hasForeignCurrency) return null
  const mean = Math.round(bucket.sum / bucket.count)
  return Number.isSafeInteger(mean) ? mean : null
}

/**
 * Removes the same payment observed in two sources. Conservative on purpose: two candidates match
 * only when they come from different connections, have the same currency and the same known
 * amount in minor units, and occurred within {@link PAYMENT_DEDUP_WINDOW_MS}. Matching is
 * one-to-one (closest in time first), so three equal payments across two sources collapse to two,
 * never to one. Of a pair the earlier one (then the lower connection id) is kept.
 * Payments with an unknown amount are never matched.
 */
export function dedupePayments(candidates: readonly Candidate[]): {
  kept: Candidate[]
  removed: Candidate[]
} {
  const order = [...candidates].sort(
    (a, b) =>
      a.at - b.at ||
      a.record.connectionId.localeCompare(b.record.connectionId) ||
      a.record.id.localeCompare(b.record.id),
  )
  const byAmount = new Map<string, number[]>()
  order.forEach((c, index) => {
    if (c.amount === null) return
    const key = `${c.record.attributes.amount!.currency}:${c.amount}`
    byAmount.set(key, [...(byAmount.get(key) ?? []), index])
  })

  const pairs: Array<{ a: number; b: number; gap: number }> = []
  for (const indexes of byAmount.values()) {
    for (let i = 0; i < indexes.length; i += 1) {
      for (let j = i + 1; j < indexes.length; j += 1) {
        const a = order[indexes[i]!]!
        const b = order[indexes[j]!]!
        if (b.at - a.at > PAYMENT_DEDUP_WINDOW_MS) break
        if (a.record.connectionId === b.record.connectionId) continue
        pairs.push({ a: indexes[i]!, b: indexes[j]!, gap: b.at - a.at })
      }
    }
  }
  pairs.sort((x, y) => x.gap - y.gap || x.a - y.a || x.b - y.b)
  const used = new Set<number>()
  const removedIndexes = new Set<number>()
  for (const pair of pairs) {
    if (used.has(pair.a) || used.has(pair.b)) continue
    used.add(pair.a)
    used.add(pair.b)
    removedIndexes.add(pair.b)
  }
  return {
    kept: order.filter((_, index) => !removedIndexes.has(index)),
    removed: order.filter((_, index) => removedIndexes.has(index)),
  }
}

export function computePaymentSources(input: {
  baseCurrency: string
  connections: readonly Connection[]
  records: readonly CanonicalRecord[]
  /** Payment ids a person marked as not coming from a customer. */
  excludedPaymentIds?: ReadonlySet<string>
  period: Period
  comparison: Period
  /** The source whose daily line is returned; `all` returns the deduplicated total. */
  mainSource: string
}): PaymentSourcesResult {
  const sources = paymentSourcesOf(input.connections)
  const ids = new Set(sources.map((c) => c.id))
  const excluded = input.excludedPaymentIds ?? new Set<string>()

  const candidates: Candidate[] = []
  const foreignCurrent = new Set<string>()
  const foreignPrevious = new Set<string>()
  for (const record of input.records) {
    if (
      record.canonicalType !== 'payment' ||
      record.deleted ||
      !ids.has(record.connectionId) ||
      record.attributes.confirmed !== true ||
      record.attributes.direction !== 'incoming' ||
      excluded.has(record.id)
    )
      continue
    const at = Date.parse(record.occurredAt)
    if (!Number.isFinite(at)) continue
    const money = record.attributes.amount
    if (money && money.currency !== input.baseCurrency) {
      if (isInPeriod(record.occurredAt, input.period)) foreignCurrent.add(record.connectionId)
      if (isInPeriod(record.occurredAt, input.comparison)) foreignPrevious.add(record.connectionId)
      continue
    }
    const amount = money && Number.isSafeInteger(money.amountMinor) ? money.amountMinor : null
    candidates.push({ record, at, amount })
  }

  const inCurrent = (c: Candidate) => isInPeriod(c.record.occurredAt, input.period)
  const inPrevious = (c: Candidate) => isInPeriod(c.record.occurredAt, input.comparison)

  const perSource = new Map<string, { current: Bucket; previous: Bucket }>()
  for (const source of sources)
    perSource.set(source.id, { current: emptyBucket(), previous: emptyBucket() })
  for (const c of candidates) {
    const buckets = perSource.get(c.record.connectionId)!
    if (inCurrent(c)) add(buckets.current, c.amount)
    else if (inPrevious(c)) add(buckets.previous, c.amount)
  }

  const { kept, removed } = dedupePayments(candidates)
  const total = { current: emptyBucket(), previous: emptyBucket() }
  for (const c of kept) {
    if (inCurrent(c)) add(total.current, c.amount)
    else if (inPrevious(c)) add(total.previous, c.amount)
  }
  const duplicatesRemoved = removed.filter(inCurrent).length

  const dailySource =
    input.mainSource === 'all'
      ? kept
      : candidates.filter((c) => c.record.connectionId === input.mainSource)
  const days = new Map<string, Bucket>()
  for (const c of dailySource) {
    if (!inCurrent(c)) continue
    const key = c.record.occurredAt.slice(0, 10)
    const bucket = days.get(key) ?? emptyBucket()
    add(bucket, c.amount)
    days.set(key, bucket)
  }

  return {
    sources: sources.map((connection) => {
      const buckets = perSource.get(connection.id)!
      return {
        connectionId: connection.id,
        displayName: connection.displayName,
        category: connection.category,
        paidMinor: valueOf(buckets.current),
        previousPaidMinor: valueOf(buckets.previous),
        averagePaymentMinor: averagePayment(buckets.current, foreignCurrent.has(connection.id)),
        previousAveragePaymentMinor: averagePayment(buckets.previous, foreignPrevious.has(connection.id)),
        health: isConnectionDegrading(connection.health.status) ? 'attention' : 'ok',
        lastSyncAt: lastDataAt(connection.health),
      }
    }),
    total: {
      paidMinor: valueOf(total.current),
      previousPaidMinor: valueOf(total.previous),
      averagePaymentMinor: averagePayment(total.current, foreignCurrent.size > 0),
      previousAveragePaymentMinor: averagePayment(total.previous, foreignPrevious.size > 0),
      duplicatesRemoved,
    },
    daily: [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, bucket]) => ({ date, paidMinor: valueOf(bucket) })),
  }
}
