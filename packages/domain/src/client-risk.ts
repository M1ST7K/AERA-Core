/**
 * ТЗ 7: детерминированное состояние клиента по commerce, SLA help-desk и lifecycle evidence.
 * Пороговые правила workspace управляют переходами; неизвестные данные не считаются негативом.
 */

export const CLIENT_STATES = [
  'onboarding',
  'active',
  'usage_drop',
  'renewal',
  'churn_risk',
] as const
export type ClientState = (typeof CLIENT_STATES)[number]

/** Nullable threshold disables that transition/risk reason. */
export type ClientRiskRules = {
  onboardingDays: number
  renewalDays: number
  declinePercent: number | null
  silenceDays: number | null
  overdueDays: number | null
  breachedTickets: number | null
  npsAtMost: number | null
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

export function parseClientRiskRules(
  input: unknown,
  base: ClientRiskRules = DEFAULT_CLIENT_RISK_RULES,
): { rules: ClientRiskRules } | { field: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { field: 'rules' }
  const rules = { ...base }
  for (const [key, value] of Object.entries(input)) {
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

export function resolveClientRiskRules(stored: unknown): ClientRiskRules {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored))
    return { ...DEFAULT_CLIENT_RISK_RULES }
  const rules = { ...DEFAULT_CLIENT_RISK_RULES }
  for (const key of Object.keys(RULE_RANGES) as (keyof ClientRiskRules)[]) {
    if (!(key in stored)) continue
    const parsed = parseClientRiskRules({ [key]: (stored as Record<string, unknown>)[key] }, rules)
    if ('rules' in parsed) (rules as Record<string, number | null>)[key] = parsed.rules[key]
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
  payments: ReadonlyArray<{
    kind: 'payment' | 'refund'
    amountMinor: number
    currency: string
    receivedAt: string
  }>
  breachedTicketIds: readonly string[]
  nps: ReadonlyArray<{ id: string; score: number; respondedAt: string }>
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
  paid: { currency: string; recentMinor: number; previousMinor: number } | null
  declinePercent: number | null
  renewalDate: string | null
  /** Stable while the same evidence persists, so action/task is once per risk episode. */
  riskKey: string | null
}

const DAY = 86_400_000
const WINDOW_DAYS = 90
const CANCELLED_RECENT_DAYS = 30
const days = (from: number, to: number) => Math.floor((to - from) / DAY)
const at = (value: string | null) => (value ? Date.parse(value) : Number.NaN)

function paidWindows(input: ClientRiskInput, now: number) {
  const compared = input.payments.filter((payment) => {
    const time = at(payment.receivedAt)
    return Number.isFinite(time) && time <= now && time > now - 2 * WINDOW_DAYS * DAY
  })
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
  const decline =
    paid && paid.previousMinor > 0 ? Math.max(0, 1 - paid.recentMinor / paid.previousMinor) : null
  const declinePercent = decline === null ? null : Math.round(decline * 100)
  const usageDrop =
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

  if (rules.overdueDays !== null) {
    for (const invoice of input.invoices) {
      if (invoice.status !== 'issued' && invoice.status !== 'partially_paid') continue
      const due = at(invoice.dueDate)
      if (Number.isFinite(due) && days(due, now) >= rules.overdueDays)
        reasons.push({ code: 'overdue_invoice', invoiceId: invoice.id, days: days(due, now) })
    }
  }

  if (rules.silenceDays !== null) {
    const payments = input.payments
      .filter((payment) => payment.kind === 'payment')
      .map((payment) => at(payment.receivedAt))
      .filter((time) => Number.isFinite(time) && time <= now)
    const last = payments.length ? Math.max(...payments) : null
    for (const sub of active) {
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

  if (usageDrop && renewalDate)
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
      cancelled <= now &&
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
  ].filter((value) => Number.isFinite(value) && value <= now)
  const firstAt = starts.length ? Math.min(...starts) : null

  const state: ClientState =
    reasons.length > 0
      ? 'churn_risk'
      : renewalDate
        ? 'renewal'
        : usageDrop
          ? 'usage_drop'
          : firstAt !== null && days(firstAt, now) < rules.onboardingDays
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
  churn_risk: 0,
  renewal: 1,
  usage_drop: 2,
  onboarding: 3,
  active: 4,
}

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
        return `обращений с нарушенным SLA: ${reason.ticketIds.length}`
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
        return `payments fell ${reason.percent}% before renewal on ${reason.renewalDate.slice(0, 10)}`
      case 'breached_tickets':
        return `tickets past SLA: ${reason.ticketIds.length}`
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
