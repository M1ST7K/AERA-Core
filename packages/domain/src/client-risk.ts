/**
 * Client states and churn risk (market TZ item 7). A client is a CRM company, or a contact
 * without a company, that has subscriptions, invoices or payments in the commerce book.
 * Pure rules: the API loads the inputs, delivers the signal and creates the manager's task.
 * Unknown inputs never count as a reason, and money in different currencies is not compared.
 */

export const CLIENT_STATES = ['onboarding', 'active', 'declining', 'renewal', 'at_risk'] as const
export type ClientState = (typeof CLIENT_STATES)[number]

/** A rule set to `null` is off. */
export type ClientRiskRules = {
  /** A client is onboarding this many days after its first subscription or payment. */
  onboardingDays: number
  /** A yearly or quarterly subscription renewing within this many days is in renewal. */
  renewalDays: number
  /** Payments of the last 90 days fell by at least this share against the 90 days before. */
  declinePercent: number | null
  /** An active subscription had no payment for this many days. */
  silenceDays: number | null
  /** An invoice is this many days past its due date. */
  overdueDays: number | null
  /** At least this many open tickets missed their resolution deadline. */
  breachedTickets: number | null
  /** The latest NPS answer of the last 90 days is at most this score (detractors are 0–6). */
  npsAtMost: number | null
  /** The health score from the recorded factors is below this. */
  healthBelow: number | null
}

export const DEFAULT_CLIENT_RISK_RULES: ClientRiskRules = {
  onboardingDays: 30,
  renewalDays: 30,
  declinePercent: 50,
  silenceDays: 60,
  overdueDays: 14,
  breachedTickets: 1,
  npsAtMost: 6,
  healthBelow: 40,
}

const RULE_RANGES: Record<keyof ClientRiskRules, readonly [number, number]> = {
  onboardingDays: [1, 365],
  renewalDays: [1, 180],
  declinePercent: [1, 100],
  silenceDays: [7, 730],
  overdueDays: [1, 365],
  breachedTickets: [1, 100],
  npsAtMost: [0, 9],
  healthBelow: [1, 100],
}

const REQUIRED_RULES = new Set<keyof ClientRiskRules>(['onboardingDays', 'renewalDays'])

/** Validates a partial rule patch; the result is the full rule set or the first bad field. */
export function parseClientRiskRules(
  input: unknown,
  base: ClientRiskRules = DEFAULT_CLIENT_RISK_RULES,
): { rules: ClientRiskRules } | { field: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { field: 'rules' }
  const rules = { ...base }
  for (const [key, value] of Object.entries(input)) {
    // Own keys only: `constructor` or `__proto__` must be a bad field, not a crash.
    if (!Object.prototype.hasOwnProperty.call(RULE_RANGES, key)) return { field: key }
    const name = key as keyof ClientRiskRules
    if (value === null && !REQUIRED_RULES.has(name)) {
      ;(rules as Record<string, number | null>)[name] = null
      continue
    }
    const [min, max] = RULE_RANGES[name]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
      return { field: key }
    ;(rules as Record<string, number | null>)[name] = value
  }
  return { rules }
}

/** Stored rules merged over the defaults; a stored value that no longer fits is ignored. */
export function resolveClientRiskRules(stored: unknown): ClientRiskRules {
  if (!stored || typeof stored !== 'object') return { ...DEFAULT_CLIENT_RISK_RULES }
  const rules = { ...DEFAULT_CLIENT_RISK_RULES }
  for (const key of Object.keys(RULE_RANGES) as (keyof ClientRiskRules)[]) {
    const parsed = parseClientRiskRules({ [key]: (stored as Record<string, unknown>)[key] })
    if (key in stored && 'rules' in parsed)
      (rules as Record<string, number | null>)[key] = parsed.rules[key]
  }
  return rules
}

export type ClientRef = { type: 'company' | 'contact'; id: string }

export type ClientRiskInput = {
  ref: ClientRef
  name: string | null
  ownerId: string | null
  subscriptions: ReadonlyArray<{
    id: string
    status: 'active' | 'paused' | 'cancelled'
    interval: 'month' | 'quarter' | 'year'
    startDate: string
    nextInvoiceDate: string | null
    cancelledAt: string | null
  }>
  invoices: ReadonlyArray<{ id: string; status: string; dueDate: string | null }>
  /** Payments and refunds that were not voided. */
  payments: ReadonlyArray<{
    kind: 'payment' | 'refund'
    amountMinor: number
    currency: string
    receivedAt: string
  }>
  /** Open tickets whose resolution deadline has passed. */
  breachedTicketIds: readonly string[]
  nps: ReadonlyArray<{ id: string; score: number; respondedAt: string }>
  /** Health score from recorded factors; null when nothing is recorded. */
  health: number | null
}

export type ClientRiskReason =
  | { code: 'overdue_invoice'; invoiceId: string; days: number }
  | { code: 'no_payments'; subscriptionId: string; lastPaymentAt: string | null; days: number }
  | { code: 'decline_before_renewal'; percent: number; renewalDate: string }
  | { code: 'breached_tickets'; ticketIds: string[] }
  | { code: 'nps_detractor'; responseId: string; score: number }
  | { code: 'low_health'; score: number }
  | { code: 'subscription_cancelled'; subscriptionId: string; cancelledAt: string }

export type ClientAssessment = {
  ref: ClientRef
  name: string | null
  ownerId: string | null
  state: ClientState
  reasons: ClientRiskReason[]
  /** Payments minus refunds of the last 90 days and the 90 before; null for mixed currencies. */
  paid: { currency: string; recentMinor: number; previousMinor: number } | null
  /** Payments fell by this share; null when nothing was paid before or it is unknown. */
  declinePercent: number | null
  /** The nearest yearly or quarterly renewal. */
  renewalDate: string | null
  /** Stable while the same reasons persist: the signal and the task are made once for it. */
  riskKey: string | null
}

const DAY = 86_400_000
const WINDOW_DAYS = 90
const CANCELLED_RECENT_DAYS = 30

const days = (from: number, to: number) => Math.floor((to - from) / DAY)
const at = (value: string | null) => (value ? Date.parse(value) : Number.NaN)

function paidWindows(input: ClientRiskInput, now: number) {
  // Only payments inside the two compared windows decide whether the currencies are comparable.
  const compared = input.payments.filter((payment) => {
    const time = at(payment.receivedAt)
    return Number.isFinite(time) && time <= now && time > now - 2 * WINDOW_DAYS * DAY
  })
  // With nothing paid in the windows, both totals are a known zero in the client's currency.
  const currencies = new Set((compared.length ? compared : input.payments).map((p) => p.currency))
  if (currencies.size !== 1) return null
  let recentMinor = 0
  let previousMinor = 0
  for (const payment of compared) {
    const time = at(payment.receivedAt)
    const signed = payment.kind === 'refund' ? -payment.amountMinor : payment.amountMinor
    if (time > now - WINDOW_DAYS * DAY) recentMinor += signed
    else if (time > now - 2 * WINDOW_DAYS * DAY) previousMinor += signed
  }
  return { currency: [...currencies][0]!, recentMinor, previousMinor }
}

export function assessClient(
  input: ClientRiskInput,
  rules: ClientRiskRules,
  nowDate: Date,
): ClientAssessment {
  const now = nowDate.getTime()
  const reasons: ClientRiskReason[] = []
  const active = input.subscriptions.filter((sub) => sub.status === 'active')

  const paid = paidWindows(input, now)
  // The rule compares the exact decline; only the shown percentage is rounded.
  const decline =
    paid && paid.previousMinor > 0 ? Math.max(0, 1 - paid.recentMinor / paid.previousMinor) : null
  const declinePercent = decline === null ? null : Math.round(decline * 100)
  // In whole minor units, so a decline exactly at the threshold is not lost to rounding.
  const declining =
    rules.declinePercent !== null &&
    paid !== null &&
    paid.previousMinor > 0 &&
    (paid.previousMinor - paid.recentMinor) * 100 >= rules.declinePercent * paid.previousMinor

  const renewals = active
    .filter((sub) => sub.interval !== 'month' && sub.nextInvoiceDate)
    .map((sub) => sub.nextInvoiceDate!)
    .filter((date) => {
      const time = at(date)
      return Number.isFinite(time) && time >= now - DAY && time <= now + rules.renewalDays * DAY
    })
    .sort()
  const renewalDate = renewals[0] ?? null

  if (rules.overdueDays !== null)
    for (const invoice of input.invoices) {
      if (invoice.status !== 'issued' && invoice.status !== 'partially_paid') continue
      const due = at(invoice.dueDate)
      if (Number.isFinite(due) && days(due, now) >= rules.overdueDays)
        reasons.push({ code: 'overdue_invoice', invoiceId: invoice.id, days: days(due, now) })
    }

  if (rules.silenceDays !== null) {
    const payments = input.payments
      .filter((payment) => payment.kind === 'payment')
      .map((payment) => at(payment.receivedAt))
      .filter((time) => Number.isFinite(time) && time <= now)
    const last = payments.length ? Math.max(...payments) : null
    for (const sub of active) {
      // Silence starts no earlier than the subscription: a purchase before it says nothing
      // about the new one.
      const start = at(sub.startDate)
      const since = last === null ? start : Number.isFinite(start) ? Math.max(last, start) : last
      if (Number.isFinite(since) && days(since, now) >= rules.silenceDays) {
        reasons.push({
          code: 'no_payments',
          subscriptionId: sub.id,
          lastPaymentAt: last === null ? null : new Date(last).toISOString(),
          days: days(since, now),
        })
        break
      }
    }
  }

  if (declining && renewalDate)
    reasons.push({ code: 'decline_before_renewal', percent: declinePercent!, renewalDate })

  if (rules.breachedTickets !== null && input.breachedTicketIds.length >= rules.breachedTickets)
    reasons.push({ code: 'breached_tickets', ticketIds: [...input.breachedTicketIds].sort() })

  if (rules.npsAtMost !== null) {
    const latest = input.nps
      .filter((item) => {
        const time = at(item.respondedAt)
        return Number.isFinite(time) && time <= now && time > now - WINDOW_DAYS * DAY
      })
      .sort((a, b) => b.respondedAt.localeCompare(a.respondedAt))[0]
    if (latest && latest.score <= rules.npsAtMost)
      reasons.push({ code: 'nps_detractor', responseId: latest.id, score: latest.score })
  }

  if (rules.healthBelow !== null && input.health !== null && input.health < rules.healthBelow)
    reasons.push({ code: 'low_health', score: Math.round(input.health) })

  for (const sub of input.subscriptions) {
    const cancelled = at(sub.cancelledAt)
    if (
      sub.status === 'cancelled' &&
      Number.isFinite(cancelled) &&
      days(cancelled, now) <= CANCELLED_RECENT_DAYS &&
      active.length === 0
    )
      reasons.push({
        code: 'subscription_cancelled',
        subscriptionId: sub.id,
        cancelledAt: sub.cancelledAt!,
      })
  }

  const starts = [
    ...input.subscriptions.map((sub) => at(sub.startDate)),
    ...input.payments.filter((p) => p.kind === 'payment').map((p) => at(p.receivedAt)),
  ].filter(Number.isFinite)
  const firstAt = starts.length ? Math.min(...starts) : null

  const state: ClientState =
    reasons.length > 0
      ? 'at_risk'
      : renewalDate
        ? 'renewal'
        : declining
          ? 'declining'
          : firstAt !== null && firstAt <= now && days(firstAt, now) < rules.onboardingDays
            ? 'onboarding'
            : 'active'

  return {
    ref: input.ref,
    name: input.name,
    ownerId: input.ownerId,
    state,
    reasons,
    paid,
    declinePercent,
    renewalDate,
    riskKey: reasons.length ? reasons.map(reasonKey).sort().join('|') : null,
  }
}

/** A reason's identity: the evidence it rests on, not its changing numbers (days, percent). */
function reasonKey(reason: ClientRiskReason): string {
  switch (reason.code) {
    case 'overdue_invoice':
      return `overdue:${reason.invoiceId}`
    case 'no_payments':
      return `silence:${reason.subscriptionId}:${reason.lastPaymentAt ?? 'never'}`
    case 'decline_before_renewal':
      return `decline:${reason.renewalDate}`
    case 'breached_tickets':
      return `tickets:${reason.ticketIds.join(',')}`
    case 'nps_detractor':
      return `nps:${reason.responseId}`
    case 'low_health':
      return 'health'
    case 'subscription_cancelled':
      return `cancelled:${reason.subscriptionId}`
  }
}

const STATE_ORDER: Record<ClientState, number> = {
  at_risk: 0,
  renewal: 1,
  declining: 2,
  onboarding: 3,
  active: 4,
}

/** Risk first, then renewal, decline, onboarding and active; by name inside a state. */
export function sortClientAssessments(items: ClientAssessment[]): ClientAssessment[] {
  return [...items].sort(
    (a, b) =>
      STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
      (a.name ?? '').localeCompare(b.name ?? '') ||
      a.ref.id.localeCompare(b.ref.id),
  )
}

const REASON_TEXT: Record<'ru' | 'en', (reason: ClientRiskReason) => string> = {
  ru: (reason) => {
    switch (reason.code) {
      case 'overdue_invoice':
        return `счёт просрочен на ${reason.days} дн.`
      case 'no_payments':
        return `нет оплат ${reason.days} дн. при активной подписке`
      case 'decline_before_renewal':
        return `оплаты упали на ${reason.percent}% перед продлением ${reason.renewalDate.slice(0, 10)}`
      case 'breached_tickets':
        return `обращений с нарушенным сроком: ${reason.ticketIds.length}`
      case 'nps_detractor':
        return `низкая оценка NPS: ${reason.score}`
      case 'low_health':
        return `низкое здоровье клиента: ${reason.score}`
      case 'subscription_cancelled':
        return `подписка отменена ${reason.cancelledAt.slice(0, 10)}`
    }
  },
  en: (reason) => {
    switch (reason.code) {
      case 'overdue_invoice':
        return `invoice ${reason.days} days overdue`
      case 'no_payments':
        return `no payments for ${reason.days} days on an active subscription`
      case 'decline_before_renewal':
        return `payments fell ${reason.percent}% before the renewal on ${reason.renewalDate.slice(0, 10)}`
      case 'breached_tickets':
        return `tickets past their deadline: ${reason.ticketIds.length}`
      case 'nps_detractor':
        return `low NPS score: ${reason.score}`
      case 'low_health':
        return `low client health: ${reason.score}`
      case 'subscription_cancelled':
        return `subscription cancelled on ${reason.cancelledAt.slice(0, 10)}`
    }
  },
}

export function clientRiskReasonText(reason: ClientRiskReason, lang: 'ru' | 'en' = 'ru'): string {
  return REASON_TEXT[lang](reason)
}
