import {
  OPEN_OUTCOME_STATES,
  type CanonicalRecord,
  type Connection,
  type Money,
} from '@aera/domain'

/**
 * Record-level facts from every connected integration for Ask AERA (user decision
 * 11.11.2026: the cabinet's own deals, clients, orders, payments and amounts may be sent
 * to the AI model to answer). Expected and paid money stay separate lines; nothing is
 * summed across revenue types.
 */

const DAY = 86_400_000

function money(value: Money | undefined): string {
  if (!value) return '—'
  const major = value.amountMinor / 100
  const text = major
    .toLocaleString('ru-RU', { maximumFractionDigits: 2 })
    .replace(/[\u00a0\u202f]/g, ' ')
  return value.currency === 'RUB' ? `${text} ₽` : `${text} ${value.currency}`
}

const TYPE_LABEL: Record<string, string> = {
  customer: 'client',
  lead: 'lead',
  opportunity: 'deal',
  booking: 'booking',
  order: 'order',
  payment: 'payment',
  product_or_service: 'product/service card',
  external_task: 'task',
  staff_member: 'staff member',
  location: 'location/store',
  web_session: 'web analytics row',
  marketing_performance: 'ad performance row',
  communication: 'message (metadata only)',
}

function words(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/ё/g, 'е')
        .split(/[^\p{L}\p{N}@.-]+/u)
        .filter((w) => w.length >= 3),
    ),
  ]
}

const STOP = new Set(
  (
    'какой какая какие каких сколько много есть меня мои мой моих наш наши сделка сделки сделок клиент ' +
    'клиенты клиентов заказ заказы заказов оплата оплаты платеж платежи платежей неделю месяц месяца ' +
    'год году день покажи скажи список топ сейчас нужно надо что это для как где когда или про при ' +
    'было будет самый самые больше всего открытые открытых последние последних the and what how'
  ).split(' '),
)

export function recordFactsText(input: {
  records: readonly CanonicalRecord[]
  connections: readonly Connection[]
  question: string
  at: Date
}): string {
  const now = input.at.getTime()
  const source = new Map(input.connections.map((c) => [c.id, c.displayName]))
  const live = input.records.filter((r) => !r.deleted && source.has(r.connectionId))
  const byRef = new Map<string, CanonicalRecord>()
  for (const r of live)
    byRef.set(
      `${r.connectionId}\u0000${r.source.providerEntityType}\u0000${r.source.providerEntityId}`,
      r,
    )
  const related = (r: CanonicalRecord, role: 'customer' | 'outcome') => {
    const ref = r.relations[role]
    if (!ref) return undefined
    return byRef.get(
      `${r.connectionId}\u0000${ref.providerEntityType}\u0000${ref.providerEntityId}`,
    )
  }
  const name = (r: CanonicalRecord) =>
    r.attributes.displayLabel?.slice(0, 160) ??
    `${TYPE_LABEL[r.canonicalType] ?? r.canonicalType} №${r.source.providerEntityId.slice(0, 24)}`
  const day = (iso: string) => iso.slice(0, 10)
  const describe = (r: CanonicalRecord) => {
    const customer = r.canonicalType !== 'customer' ? related(r, 'customer') : undefined
    const parts = [
      `${TYPE_LABEL[r.canonicalType] ?? r.canonicalType} «${name(r)}»`,
      r.nativeStatus
        ? `status «${r.nativeStatus.slice(0, 60)}»`
        : r.state
          ? `state ${r.state}`
          : '',
      r.attributes.expectedValue ? `expected ${money(r.attributes.expectedValue)}` : '',
      r.attributes.amount
        ? `${r.attributes.direction === 'refund' ? 'refund' : r.attributes.confirmed === false ? 'unconfirmed amount' : 'amount'} ${money(r.attributes.amount)}`
        : '',
      customer ? `client «${name(customer)}»` : '',
      `date ${day(r.occurredAt)}`,
      `source ${source.get(r.connectionId)}`,
    ]
    return parts.filter(Boolean).join(', ')
  }

  const out: string[] = ['', 'Records from connected integrations (stored in AERA):']
  // Inventory: what each source holds.
  const inventory = new Map<string, Map<string, number>>()
  for (const r of live) {
    const types = inventory.get(r.connectionId) ?? new Map<string, number>()
    types.set(r.canonicalType, (types.get(r.canonicalType) ?? 0) + 1)
    inventory.set(r.connectionId, types)
  }
  for (const [connectionId, types] of inventory)
    out.push(
      `- ${source.get(connectionId)}: ` +
        [...types.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([type, n]) => `${TYPE_LABEL[type] ?? type} ${n}`)
          .join(', '),
    )

  const since30 = now - 30 * DAY
  const recent = (r: CanonicalRecord, from: number) => {
    const ms = Date.parse(r.occurredAt)
    return ms >= from && ms <= now
  }
  const section = (title: string, rows: CanonicalRecord[]) => {
    if (!rows.length) return
    out.push(title)
    rows.forEach((r, i) => out.push(`${i + 1}. ${describe(r)}`))
  }
  const value = (r: CanonicalRecord) =>
    r.attributes.expectedValue?.amountMinor ?? r.attributes.amount?.amountMinor ?? 0

  const open = live
    .filter(
      (r) =>
        (r.canonicalType === 'opportunity' ||
          r.canonicalType === 'order' ||
          r.canonicalType === 'booking') &&
        r.state !== undefined &&
        OPEN_OUTCOME_STATES.includes(r.state),
    )
    .sort((a, b) => value(b) - value(a) || b.occurredAt.localeCompare(a.occurredAt))
  out.push(`Open deals/orders/bookings: ${open.length}.`)
  section('Largest open deals/orders:', open.slice(0, 15))

  const won = live
    .filter(
      (r) =>
        (r.canonicalType === 'opportunity' || r.canonicalType === 'order') &&
        r.state === 'completed' &&
        recent(r, since30),
    )
    .sort((a, b) => value(b) - value(a))
  section(
    `Largest completed deals/orders, last 30 days (${won.length} in total):`,
    won.slice(0, 10),
  )

  const lost = live
    .filter((r) => (r.state === 'lost' || r.state === 'cancelled') && recent(r, since30))
    .sort((a, b) => value(b) - value(a))
  section(`Largest lost/cancelled deals, last 30 days (${lost.length} in total):`, lost.slice(0, 8))

  const payments = live
    .filter((r) => r.canonicalType === 'payment' && recent(r, since30) && r.attributes.amount)
    .sort(
      (a, b) => (b.attributes.amount?.amountMinor ?? 0) - (a.attributes.amount?.amountMinor ?? 0),
    )
  section(`Largest payments, last 30 days (${payments.length} in total):`, payments.slice(0, 10))

  // Clients by confirmed incoming payments, 90 days, per currency.
  const since90 = now - 90 * DAY
  const paidBy = new Map<
    string,
    { customer: CanonicalRecord; minor: number; currency: string; count: number }
  >()
  for (const p of live) {
    if (p.canonicalType !== 'payment' || !recent(p, since90) || !p.attributes.amount) continue
    if (p.attributes.confirmed === false || p.attributes.direction === 'refund') continue
    const customer =
      related(p, 'customer') ??
      (() => {
        const outcome = related(p, 'outcome')
        return outcome ? related(outcome, 'customer') : undefined
      })()
    if (!customer) continue
    const key = `${customer.id}\u0000${p.attributes.amount.currency}`
    const entry = paidBy.get(key) ?? {
      customer,
      minor: 0,
      currency: p.attributes.amount.currency,
      count: 0,
    }
    entry.minor += p.attributes.amount.amountMinor
    entry.count += 1
    paidBy.set(key, entry)
  }
  const topClients = [...paidBy.values()].sort((a, b) => b.minor - a.minor).slice(0, 10)
  if (topClients.length) {
    out.push('Top clients by confirmed payments, last 90 days:')
    topClients.forEach((c, i) =>
      out.push(
        `${i + 1}. «${name(c.customer)}» (${source.get(c.customer.connectionId)}): ${money({ amountMinor: c.minor, currency: c.currency })}, payments ${c.count}`,
      ),
    )
  }

  const newClients = live.filter(
    (r) => (r.canonicalType === 'customer' || r.canonicalType === 'lead') && recent(r, since30),
  )
  out.push(`New clients and leads, last 30 days: ${newClients.length}.`)

  // Records the question names.
  const terms = words(input.question).filter((w) => !STOP.has(w))
  if (terms.length) {
    const matched = live
      .filter((r) => r.canonicalType !== 'product_or_service')
      .map((r) => {
        const hay =
          `${r.attributes.displayLabel ?? ''} ${r.nativeStatus ?? ''} ${r.attributes.campaignName ?? ''}`
            .toLowerCase()
            .replace(/ё/g, 'е')
        return {
          r,
          hits: terms.filter((t) => hay.includes(t.length > 5 ? t.slice(0, -2) : t)).length,
        }
      })
      .filter((m) => m.hits > 0)
      .sort((a, b) => b.hits - a.hits || b.r.occurredAt.localeCompare(a.r.occurredAt))
    if (matched.length) {
      out.push(
        `Records matching the question (${matched.length} found, ${Math.min(20, matched.length)} shown):`,
      )
      matched.slice(0, 20).forEach((m) => out.push(`- ${describe(m.r)}`))
    }
  }
  return out.join('\n')
}
