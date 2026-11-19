import {
  OPEN_OUTCOME_STATES,
  type CanonicalRecord,
  type Connection,
  type Money,
} from '@aera/domain'
import { askModelPersonText } from './ask-aera-model-pii'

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
  // A client's label is often their phone or email in the source: masked for the model.
  const label = (r: CanonicalRecord, text: string) =>
    r.canonicalType === 'customer' || r.canonicalType === 'lead' ? askModelPersonText(text) : text
  const name = (r: CanonicalRecord) => {
    const text = r.attributes.displayLabel?.slice(0, 160)
    return text !== undefined
      ? label(r, text)
      : `${TYPE_LABEL[r.canonicalType] ?? r.canonicalType} №${r.source.providerEntityId.slice(0, 24)}`
  }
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
  section('Largest open deals/orders:', open.slice(0, 25))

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
    won.slice(0, 15),
  )

  const lost = live
    .filter((r) => (r.state === 'lost' || r.state === 'cancelled') && recent(r, since30))
    .sort((a, b) => value(b) - value(a))
  section(
    `Largest lost/cancelled deals, last 30 days (${lost.length} in total):`,
    lost.slice(0, 10),
  )

  const payments = live
    .filter((r) => r.canonicalType === 'payment' && recent(r, since30) && r.attributes.amount)
    .sort(
      (a, b) => (b.attributes.amount?.amountMinor ?? 0) - (a.attributes.amount?.amountMinor ?? 0),
    )
  section(`Largest payments, last 30 days (${payments.length} in total):`, payments.slice(0, 15))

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
  const topClients = [...paidBy.values()].sort((a, b) => b.minor - a.minor).slice(0, 20)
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

  out.push(...aggregateLines(live, now, money))

  // Records the question names, with everything linked to a named client.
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
        `Records matching the question (${matched.length} found, ${Math.min(40, matched.length)} shown):`,
      )
      matched.slice(0, 40).forEach((m) => out.push(`- ${describe(m.r)}`))
      // A named client: list their deals, orders and payments too (HubSpot's record timeline).
      const clients = matched
        .map((m) => m.r)
        .filter((r) => r.canonicalType === 'customer' || r.canonicalType === 'lead')
        .slice(0, 3)
      for (const client of clients) {
        const ref = `${client.source.providerEntityType}\u0000${client.source.providerEntityId}`
        const linked = live
          .filter((r) => {
            if (r.connectionId !== client.connectionId || r.id === client.id) return false
            const own = r.relations.customer ?? r.relations.lead
            return own ? `${own.providerEntityType}\u0000${own.providerEntityId}` === ref : false
          })
          .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
        if (!linked.length) continue
        out.push(`Everything linked to «${name(client)}» (${linked.length} records):`)
        linked.slice(0, 25).forEach((r) => out.push(`- ${describe(r)}`))
      }
    }
  }
  return out.join('\n')
}

type MoneyFormat = (value: Money | undefined) => string

/** Adds a money value into a per-currency bucket; currencies are never summed together. */
function addMoney(bucket: Map<string, number>, value: Money | undefined) {
  if (!value) return
  bucket.set(value.currency, (bucket.get(value.currency) ?? 0) + value.amountMinor)
}

function moneyList(bucket: Map<string, number>, money: MoneyFormat): string {
  if (!bucket.size) return 'amount unknown'
  return [...bucket].map(([currency, amountMinor]) => money({ amountMinor, currency })).join(' + ')
}

const MONTH = (iso: string) => iso.slice(0, 7)

/**
 * Totals over EVERY stored record (not a sample): pipeline stages, outcome states, a 12-month
 * trend, marketing campaigns, communications and tasks. Lists elsewhere are capped; these
 * counts and sums are not, so the model can answer "how many / how much" for any source.
 */
export function aggregateLines(
  live: readonly CanonicalRecord[],
  now: number,
  money: MoneyFormat,
): string[] {
  const out: string[] = []
  const deals = live.filter((r) => r.canonicalType === 'opportunity' || r.canonicalType === 'order')

  // Outcome states over all deals/orders.
  const states = new Map<string, { count: number; expected: Map<string, number> }>()
  for (const r of deals) {
    const key = `${r.canonicalType === 'order' ? 'orders' : 'deals'} ${r.state ?? 'unknown'}`
    const entry = states.get(key) ?? { count: 0, expected: new Map() }
    entry.count += 1
    addMoney(entry.expected, r.attributes.expectedValue ?? r.attributes.amount)
    states.set(key, entry)
  }
  if (states.size) {
    out.push('All deals/orders by state (every stored record):')
    for (const [key, v] of [...states].sort((a, b) => b[1].count - a[1].count))
      out.push(`- ${key}: ${v.count}, ${moneyList(v.expected, money)}`)
  }

  // Pipeline stages as the source names them (amoCRM, Bitrix24, Pipedrive …).
  const stages = new Map<string, { count: number; expected: Map<string, number> }>()
  for (const r of deals) {
    if (!r.state || !OPEN_OUTCOME_STATES.includes(r.state)) continue
    const stage = r.attributes.funnelStage
    const label = stage?.stageName
      ? `${stage.pipelineName ?? 'pipeline'} → ${stage.stageName}`
      : r.nativeStatus
    if (!label) continue
    const entry = stages.get(label) ?? { count: 0, expected: new Map() }
    entry.count += 1
    addMoney(entry.expected, r.attributes.expectedValue)
    stages.set(label, entry)
  }
  if (stages.size) {
    out.push('Open deals by pipeline stage:')
    for (const [label, v] of [...stages].sort((a, b) => b[1].count - a[1].count).slice(0, 30))
      out.push(`- ${label.slice(0, 120)}: ${v.count}, ${moneyList(v.expected, money)}`)
  }

  // Stale open deals: no change for two weeks.
  const staleFrom = now - 14 * DAY
  const stale = deals.filter(
    (r) => r.state && OPEN_OUTCOME_STATES.includes(r.state) && Date.parse(r.updatedAt) < staleFrom,
  )
  if (stale.length) out.push(`Open deals/orders without changes for 14+ days: ${stale.length}.`)

  // 12-month trend.
  const months = new Map<
    string,
    {
      created: number
      won: number
      wonMoney: Map<string, number>
      lost: number
      paid: Map<string, number>
      payments: number
    }
  >()
  const firstMonth = new Date(now - 365 * DAY).toISOString().slice(0, 7)
  const bucket = (iso: string) => {
    const key = MONTH(iso)
    if (key < firstMonth || Date.parse(iso) > now) return null
    let entry = months.get(key)
    if (!entry) {
      entry = { created: 0, won: 0, wonMoney: new Map(), lost: 0, paid: new Map(), payments: 0 }
      months.set(key, entry)
    }
    return entry
  }
  for (const r of deals) {
    const entry = bucket(r.occurredAt)
    if (!entry) continue
    entry.created += 1
    if (r.state === 'completed') {
      entry.won += 1
      addMoney(entry.wonMoney, r.attributes.amount ?? r.attributes.expectedValue)
    } else if (r.state === 'lost' || r.state === 'cancelled') entry.lost += 1
  }
  for (const r of live) {
    if (r.canonicalType !== 'payment' || !r.attributes.amount) continue
    if (r.attributes.confirmed === false || r.attributes.direction === 'refund') continue
    const entry = bucket(r.occurredAt)
    if (!entry) continue
    entry.payments += 1
    addMoney(entry.paid, r.attributes.amount)
  }
  if (months.size) {
    out.push(
      'Monthly trend, last 12 months (by record date; deals/orders: created, of them completed with amount, lost; confirmed incoming payments):',
    )
    for (const [key, v] of [...months].sort((a, b) => a[0].localeCompare(b[0])))
      out.push(
        `- ${key}: created ${v.created}, completed ${v.won} (${moneyList(v.wonMoney, money)}), lost ${v.lost}; payments ${v.payments} (${moneyList(v.paid, money)})`,
      )
  }

  // Advertising: campaigns, last 30 days.
  const since30 = now - 30 * DAY
  const campaigns = new Map<
    string,
    { spend: Map<string, number>; clicks: number; impressions: number; conversions: number }
  >()
  for (const r of live) {
    if (r.canonicalType !== 'marketing_performance') continue
    const at = Date.parse(r.attributes.periodStart ?? r.occurredAt)
    if (at < since30 || at > now) continue
    const key = r.attributes.campaignName ?? r.attributes.campaignId ?? 'без названия'
    const entry = campaigns.get(key) ?? {
      spend: new Map(),
      clicks: 0,
      impressions: 0,
      conversions: 0,
    }
    addMoney(entry.spend, r.attributes.spend)
    entry.clicks += r.attributes.clicks ?? 0
    entry.impressions += r.attributes.impressions ?? 0
    entry.conversions += r.attributes.conversions ?? 0
    campaigns.set(key, entry)
  }
  if (campaigns.size) {
    out.push('Ad campaigns, last 30 days (spend is cost, never revenue):')
    const spendOf = (v: { spend: Map<string, number> }) =>
      [...v.spend.values()].reduce((a, b) => a + b, 0)
    for (const [key, v] of [...campaigns]
      .sort((a, b) => spendOf(b[1]) - spendOf(a[1]))
      .slice(0, 20))
      out.push(
        `- ${key.slice(0, 100)}: spend ${moneyList(v.spend, money)}, impressions ${v.impressions}, clicks ${v.clicks}, conversions ${v.conversions}`,
      )
  }

  // Communications (metadata only) and tasks, last 30 days.
  let incoming = 0
  let outgoing = 0
  let unanswered = 0
  const tasks = new Map<string, number>()
  for (const r of live) {
    const at = Date.parse(r.occurredAt)
    if (r.canonicalType === 'communication' && at >= since30 && at <= now) {
      if (r.attributes.messageDirection === 'incoming') incoming += 1
      else if (r.attributes.messageDirection === 'outgoing') outgoing += 1
      if (r.attributes.closedWithoutReply) unanswered += 1
    }
    if (r.canonicalType === 'external_task') {
      const key = r.nativeStatus ?? r.state ?? 'unknown'
      tasks.set(key, (tasks.get(key) ?? 0) + 1)
    }
  }
  if (incoming || outgoing)
    out.push(
      `Messages, last 30 days: incoming ${incoming}, outgoing ${outgoing}, closed without reply ${unanswered}.`,
    )
  if (tasks.size)
    out.push(
      'Tasks by status: ' +
        [...tasks]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 12)
          .map(([key, n]) => `${key.slice(0, 60)} ${n}`)
          .join(', ') +
        '.',
    )
  return out
}
