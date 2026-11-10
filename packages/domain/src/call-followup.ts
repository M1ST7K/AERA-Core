/**
 * «Звонок есть, сделки/лида нет». Чистые правила без I/O: вызывающий код загружает звонки
 * и факты CRM, а этот модуль решает, какие входящие звонки уже просрочили окно обработки.
 */

import type { MetricProvenance, MetricResult, TrustClass } from './metrics'

export const CALL_FOLLOWUP_LIMITS = {
  defaultHours: 24,
  minHours: 1,
  maxHours: 168,
  /** После дедлайна звонок остаётся актуальным ещё неделю. */
  lookbackHours: 7 * 24,
  /** Уже существующая сделка клиента тоже означает, что звонок не потерян. */
  activityBeforeCallDays: 30,
  maxItems: 50,
  /** Bound the owner-maintained phone exclusion list. */
  maxExcludedPhones: 100,
} as const

/**
 * Сопоставимый ключ телефона: только цифры; российские 8XXXXXXXXXX и 9XXXXXXXXX приводятся к
 * 7XXXXXXXXXX. Короткие внутренние/служебные номера и мусор не участвуют в сигнале.
 */
export function normalizePhone(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  const text = String(raw).trim()
  if (!text || text.length > 40) return null
  let digits = text.replace(/\D/g, '')
  if (digits.length === 11 && digits.startsWith('8')) digits = `7${digits.slice(1)}`
  else if (digits.length === 10 && digits.startsWith('9')) digits = `7${digits}`
  if (digits.length < 10 || digits.length > 15) return null
  return digits
}

/** Маска для уведомлений: номера клиентов целиком в мессенджер не отправляются. */
export function maskPhone(key: string): string {
  const country = key.length === 11 && key.startsWith('7') ? '7' : key.slice(0, key.length - 10)
  const rest = key.slice(country.length)
  return `+${country} ${rest.slice(0, 3)} ***-**-${rest.slice(-2)}`
}

export type FollowupCall = {
  id: string
  phoneKey: string | null
  direction: string | null
  outcome: string | null
  occurredAt: string | null
  /** Talk time; null when the telephony did not report it. */
  durationSeconds?: number | null
}

/**
 * Факт CRM, который означает, что номер уже взят в работу. Для внешних CRM `phoneHash` может
 * быть SHA-256 нормализованного номера; сырой телефон для такого факта хранить не требуется.
 */
export type FollowupCrmActivity = {
  id: string
  kind: 'lead' | 'deal'
  createdAt: string
  phoneKey?: string | null
  phoneHash?: string | null
}

export type CallWithoutDeal = {
  phoneKey: string
  masked: string
  calls: number
  missed: number
  firstAt: string
  lastAt: string
  /**
   * A qualified enquiry: at least one call was missed, or answered and long enough to be a real
   * conversation (or its length is unknown). Short answered calls (wrong numbers, robocalls)
   * stay in the list but never feed the potential-loss estimate.
   */
  qualified: boolean
  /** AERA call-log ids of this number in the window, newest first (at most 5): the evidence. */
  callIds: string[]
  /**
   * What the CRM lookup found for this number. `no_party`: no contact/customer has it.
   * `party_without_deal`: a contact has it but no lead/deal was opened around the call, which
   * also covers a deal the AERA connection may not be allowed to read.
   */
  match: 'no_party' | 'party_without_deal'
}

/** A CRM contact/customer that carries a phone (raw key or SHA-256 of it). */
export type FollowupCrmParty = { phoneKey?: string | null; phoneHash?: string | null }

export const CALL_EVIDENCE_IDS = 5

export type CallFollowupInput = {
  calls: readonly FollowupCall[]
  activities: readonly FollowupCrmActivity[]
  /** Contacts/customers seen during the lookup; only used to explain the match. */
  parties?: readonly FollowupCrmParty[]
  now: Date
  hours?: number
  /** SHA-256(normalized phone), supplied by the I/O layer so this domain package stays crypto-free. */
  phoneHash?: (phoneKey: string) => string
}

const HOUR = 3_600_000

export function clampFollowupHours(hours: number | undefined): number {
  if (hours === undefined || !Number.isInteger(hours)) return CALL_FOLLOWUP_LIMITS.defaultHours
  return Math.min(CALL_FOLLOWUP_LIMITS.maxHours, Math.max(CALL_FOLLOWUP_LIMITS.minHours, hours))
}

/** Входящие номера без лида/сделки после `hours`, повторные звонки сгруппированы. */
export function findCallsWithoutDeal(input: CallFollowupInput): CallWithoutDeal[] {
  const hours = clampFollowupHours(input.hours)
  const now = input.now.getTime()
  const from = now - (hours + CALL_FOLLOWUP_LIMITS.lookbackHours) * HOUR
  const groups = new Map<
    string,
    { at: number[]; ids: Array<{ id: string; at: number }>; missed: number; qualified: boolean }
  >()

  for (const call of input.calls) {
    if (call.direction !== 'inbound' || !call.phoneKey) continue
    const at = call.occurredAt ? Date.parse(call.occurredAt) : Number.NaN
    if (!Number.isFinite(at) || at < from || at > now) continue
    const group = groups.get(call.phoneKey) ?? { at: [], ids: [], missed: 0, qualified: false }
    group.at.push(at)
    group.ids.push({ id: call.id, at })
    const missed = call.outcome === 'missed' || call.outcome === 'voicemail'
    if (missed) group.missed += 1
    const duration = call.durationSeconds
    if (
      missed ||
      duration === undefined ||
      duration === null ||
      duration >= CALL_LOSS_LIMITS.minConversationSeconds
    )
      group.qualified = true
    groups.set(call.phoneKey, group)
  }

  const result: CallWithoutDeal[] = []
  for (const [phoneKey, group] of groups) {
    const firstAt = Math.min(...group.at)
    const lastAt = Math.max(...group.at)
    if (firstAt > now - hours * HOUR) continue
    const earliest = firstAt - CALL_FOLLOWUP_LIMITS.activityBeforeCallDays * 24 * HOUR
    const hash = input.phoneHash?.(phoneKey)
    const handled = input.activities.some((activity) => {
      const created = Date.parse(activity.createdAt)
      if (!Number.isFinite(created) || created < earliest || created > now) return false
      return activity.phoneKey === phoneKey || (hash !== undefined && activity.phoneHash === hash)
    })
    if (handled) continue
    const known = (input.parties ?? []).some(
      (party) => party.phoneKey === phoneKey || (hash !== undefined && party.phoneHash === hash),
    )
    result.push({
      phoneKey,
      masked: maskPhone(phoneKey),
      calls: group.at.length,
      missed: group.missed,
      firstAt: new Date(firstAt).toISOString(),
      lastAt: new Date(lastAt).toISOString(),
      qualified: group.qualified,
      callIds: group.ids
        .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
        .slice(0, CALL_EVIDENCE_IDS)
        .map((item) => item.id),
      match: known ? 'party_without_deal' : 'no_party',
    })
  }

  return result
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.phoneKey.localeCompare(b.phoneKey))
    .slice(0, CALL_FOLLOWUP_LIMITS.maxItems)
}

/** Potential loss from calls without a CRM record: an estimate, never a fact. */
export const CALL_LOSS_LIMITS = {
  /** History used for the observed conversion and average paid check. */
  lookbackDays: 90,
  /** Below this sample the conversion is noise, so no amount is shown. */
  minIntents: 20,
  minCompleted: 3,
  /** Answered calls shorter than this are not counted as enquiries. */
  minConversationSeconds: 15,
} as const

export const CALL_LOSS_FORMULA =
  'qualified_enquiries × lead_to_completed_rate × avg_verified_revenue_per_completed' as const

export type CallLossUnavailableReason =
  | 'NO_QUALIFIED_ENQUIRIES'
  | 'CONVERSION_UNAVAILABLE'
  | 'AVERAGE_CHECK_UNAVAILABLE'
  | 'INSUFFICIENT_HISTORY'

export type PotentialCallLoss = {
  /** Minor units of `currency`; null when the estimate cannot be made honestly. */
  valueMinor: number | null
  currency: string
  availability: 'available' | 'unavailable'
  unavailableReason: CallLossUnavailableReason | null
  /** DERIVED when every input is clean, DEGRADED when an input is degraded. */
  trust: TrustClass
  formula: typeof CALL_LOSS_FORMULA
  qualifiedEnquiries: number
  conversion: { rate: number | null; completed: number | null; intents: number | null }
  averagePaidCheckMinor: number | null
  basis: { from: string; to: string; days: number }
  /** Connections and entities the conversion and the check were computed from. */
  sources: MetricProvenance[]
}

function unique(provenance: readonly MetricProvenance[]): MetricProvenance[] {
  const seen = new Map<string, MetricProvenance>()
  for (const item of provenance)
    seen.set(`${item.connectionId}|${item.capability}|${item.sourceEntity}`, item)
  return [...seen.values()].sort(
    (a, b) =>
      a.connectionId.localeCompare(b.connectionId) ||
      a.capability.localeCompare(b.capability) ||
      a.sourceEntity.localeCompare(b.sourceEntity),
  )
}

/**
 * «Потенциальная потеря» = qualified distinct callers without a lead/deal × the workspace's own
 * observed lead→completed conversion × its own average verified paid revenue per completed
 * outcome, over the same look-back window. Each caller is counted once (the list is already
 * grouped by number), so repeat calls never double the amount. Any missing or too-thin input
 * makes the whole estimate unavailable (shown as «—»), never 0.
 */
export function estimateCallLoss(input: {
  items: readonly Pick<CallWithoutDeal, 'qualified'>[]
  conversion: MetricResult
  averagePaidCheck: MetricResult
  intents: number | null
  completed: number | null
  currency: string
  basis: { from: string; to: string; days: number }
}): PotentialCallLoss {
  const qualifiedEnquiries = input.items.filter((item) => item.qualified).length
  const sources = unique([...input.conversion.provenance, ...input.averagePaidCheck.provenance])
  const base = {
    currency: input.currency,
    formula: CALL_LOSS_FORMULA,
    qualifiedEnquiries,
    conversion: {
      rate: input.conversion.value,
      completed: input.completed,
      intents: input.intents,
    },
    averagePaidCheckMinor: input.averagePaidCheck.value,
    basis: input.basis,
    sources,
  }
  const unavailable = (reason: CallLossUnavailableReason): PotentialCallLoss => ({
    ...base,
    valueMinor: null,
    availability: 'unavailable',
    unavailableReason: reason,
    trust: 'UNAVAILABLE',
  })
  const usable = (metric: MetricResult) =>
    metric.value !== null &&
    Number.isFinite(metric.value) &&
    metric.availability !== 'unavailable' &&
    metric.trust !== 'UNAVAILABLE'

  if (qualifiedEnquiries === 0) return unavailable('NO_QUALIFIED_ENQUIRIES')
  if (!usable(input.conversion)) return unavailable('CONVERSION_UNAVAILABLE')
  if (!usable(input.averagePaidCheck) || (input.averagePaidCheck.value ?? 0) <= 0)
    return unavailable('AVERAGE_CHECK_UNAVAILABLE')
  if (
    input.intents === null ||
    input.completed === null ||
    input.intents < CALL_LOSS_LIMITS.minIntents ||
    input.completed < CALL_LOSS_LIMITS.minCompleted
  )
    return unavailable('INSUFFICIENT_HISTORY')

  const rate = Math.min(1, Math.max(0, input.conversion.value as number))
  const degraded =
    input.conversion.availability === 'degraded' ||
    input.averagePaidCheck.availability === 'degraded' ||
    input.conversion.trust === 'DEGRADED' ||
    input.averagePaidCheck.trust === 'DEGRADED'
  return {
    ...base,
    conversion: { ...base.conversion, rate },
    valueMinor: Math.round(qualifiedEnquiries * rate * (input.averagePaidCheck.value as number)),
    availability: 'available',
    unavailableReason: null,
    trust: degraded ? 'DEGRADED' : 'DERIVED',
  }
}
