import {
  OPEN_OUTCOME_STATES,
  isOutcomeBearing,
  type CanonicalRecord,
  type PaymentDecision,
  type ProviderRef,
} from '@aera/domain'

/**
 * Business details for a free-form Ask AERA question: who paid, which deals wait for money, which
 * products and channels sell. Ask AERA used to see only totals and gave thin, generic answers
 * (06.11 audit). Every line is computed here from canonical records, so the model only quotes it.
 * Lists are bounded so the prompt stays small and the spend predictable.
 */
const DAY = 86_400_000
const LIST = 8

type Locale = 'ru' | 'en'

const refKey = (connectionId: string, ref: ProviderRef) =>
  `${connectionId}\u0000${ref.providerEntityType}\u0000${ref.providerEntityId}`

function money(amountMinor: number, currency: string, locale: Locale): string {
  try {
    return new Intl.NumberFormat(locale === 'ru' ? 'ru-RU' : 'en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: 0,
    }).format(amountMinor / 100)
  } catch {
    return `${Math.round(amountMinor / 100)} ${currency}`
  }
}

type Sum = { amountMinor: number; currency: string; count: number }

function add(map: Map<string, Sum>, key: string, amountMinor: number, currency: string) {
  const current = map.get(key)
  if (current && current.currency === currency) {
    current.amountMinor += amountMinor
    current.count += 1
  } else if (!current) map.set(key, { amountMinor, currency, count: 1 })
}

const top = (map: Map<string, Sum>) =>
  [...map.entries()].sort((a, b) => b[1].amountMinor - a[1].amountMinor).slice(0, LIST)

export function businessDetails(input: {
  records: readonly CanonicalRecord[]
  decisions?: readonly PaymentDecision[]
  at: Date
  days: number
  locale: Locale
}): string[] {
  const { at, days, locale } = input
  const from = at.getTime() - days * DAY
  const live = input.records.filter((record) => !record.deleted)
  const labels = new Map<string, string>()
  for (const record of live) {
    const label = record.attributes.displayLabel?.trim()
    if (label) labels.set(refKey(record.connectionId, record.source), label)
  }
  const labelOf = (record: CanonicalRecord, role: 'customer' | 'product') => {
    const ref = record.relations[role]
    return ref ? (labels.get(refKey(record.connectionId, ref)) ?? null) : null
  }
  const notCustomer = new Set(
    (input.decisions ?? []).filter((d) => d.kind === 'not_customer').map((d) => d.paymentId),
  )
  const inPeriod = (record: CanonicalRecord) => {
    const time = Date.parse(record.occurredAt)
    return Number.isFinite(time) && time >= from && time <= at.getTime()
  }

  const lines: string[] = []

  // Payments: by customer and by week.
  const payments = live.filter(
    (record) =>
      record.canonicalType === 'payment' &&
      record.attributes.direction !== 'refund' &&
      record.attributes.amount &&
      !notCustomer.has(record.id) &&
      inPeriod(record),
  )
  const byCustomer = new Map<string, Sum>()
  const weeks = new Map<string, Sum>()
  let unnamed = 0
  for (const payment of payments) {
    const amount = payment.attributes.amount!
    const name = labelOf(payment, 'customer')
    if (name) add(byCustomer, name, amount.amountMinor, amount.currency)
    else unnamed += 1
    const weekIndex = Math.floor((at.getTime() - Date.parse(payment.occurredAt)) / (7 * DAY))
    const weekEnd = new Date(at.getTime() - weekIndex * 7 * DAY).toISOString().slice(0, 10)
    add(weeks, weekEnd, amount.amountMinor, amount.currency)
  }
  if (byCustomer.size) {
    lines.push(`Top customers by paid money, last ${days} days (name — paid, number of payments):`)
    for (const [name, sum] of top(byCustomer))
      lines.push(`- ${name} — ${money(sum.amountMinor, sum.currency, locale)}, ${sum.count}`)
    if (unnamed) lines.push(`Payments without a known customer: ${unnamed}.`)
  }
  if (weeks.size > 1) {
    lines.push('Paid money by week (week ending — paid, payments):')
    for (const [end, sum] of [...weeks.entries()].sort((a, b) => a[0].localeCompare(b[0])))
      lines.push(`- ${end} — ${money(sum.amountMinor, sum.currency, locale)}, ${sum.count}`)
  }

  // Open deals and orders that still wait for money.
  const outcomes = live.filter((record) => isOutcomeBearing(record.canonicalType))
  const open = outcomes.filter(
    (record) => record.state && (OPEN_OUTCOME_STATES as readonly string[]).includes(record.state),
  )
  if (open.length) {
    const valued = open
      .filter((record) => record.attributes.expectedValue)
      .sort(
        (a, b) =>
          (b.attributes.expectedValue?.amountMinor ?? 0) -
          (a.attributes.expectedValue?.amountMinor ?? 0),
      )
    lines.push(
      `Open deals and orders: ${open.length}. Largest (name — customer — expected amount — stage — days open):`,
    )
    for (const record of valued.slice(0, LIST)) {
      const value = record.attributes.expectedValue!
      const age = Math.max(0, Math.floor((at.getTime() - Date.parse(record.occurredAt)) / DAY))
      lines.push(
        `- ${record.attributes.displayLabel ?? '—'} — ${labelOf(record, 'customer') ?? '—'} — ${money(value.amountMinor, value.currency, locale)} — ${record.attributes.funnelStage?.stageName ?? record.nativeStatus ?? '—'} — ${Number.isFinite(age) ? age : '—'}`,
      )
    }
    const stages = new Map<string, number>()
    for (const record of open) {
      const stage = record.attributes.funnelStage?.stageName ?? record.nativeStatus
      if (stage) stages.set(stage, (stages.get(stage) ?? 0) + 1)
    }
    if (stages.size)
      lines.push(
        `Open deals by stage: ${[...stages.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([stage, count]) => `${stage} ${count}`)
          .join(', ')}.`,
      )
  }

  // What sells: products and channels of deals/orders created in the period.
  const recent = outcomes.filter(inPeriod)
  const products = new Map<string, Sum>()
  const channels = new Map<string, Sum>()
  for (const record of recent) {
    const value = record.attributes.amount ?? record.attributes.expectedValue
    const product = labelOf(record, 'product')
    if (product) add(products, product, value?.amountMinor ?? 0, value?.currency ?? 'RUB')
    const channel = record.attributes.utm?.source
    if (channel) add(channels, channel, value?.amountMinor ?? 0, value?.currency ?? 'RUB')
  }
  if (products.size) {
    lines.push(`Products and services in deals/orders, last ${days} days (name — amount, deals):`)
    for (const [name, sum] of top(products))
      lines.push(`- ${name} — ${money(sum.amountMinor, sum.currency, locale)}, ${sum.count}`)
  }
  if (channels.size) {
    lines.push(`Deals/orders by traffic source (utm_source — amount, deals):`)
    for (const [name, sum] of top(channels))
      lines.push(`- ${name} — ${money(sum.amountMinor, sum.currency, locale)}, ${sum.count}`)
  }
  if (recent.length) {
    const completed = recent.filter((record) => record.state === 'completed').length
    const lost = recent.filter(
      (record) => record.state === 'lost' || record.state === 'cancelled',
    ).length
    lines.push(
      `Deals/orders created in the last ${days} days: ${recent.length}; completed ${completed}; lost or cancelled ${lost}.`,
    )
  }
  return lines
}
