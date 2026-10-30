/**
 * «Звонок есть, сделки/лида нет». Чистые правила без I/O: вызывающий код загружает звонки
 * и факты CRM, а этот модуль решает, какие входящие звонки уже просрочили окно обработки.
 */

export const CALL_FOLLOWUP_LIMITS = {
  defaultHours: 24,
  minHours: 1,
  maxHours: 168,
  /** После дедлайна звонок остаётся актуальным ещё неделю. */
  lookbackHours: 7 * 24,
  /** Уже существующая сделка клиента тоже означает, что звонок не потерян. */
  activityBeforeCallDays: 30,
  maxItems: 50,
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
}

export type CallFollowupInput = {
  calls: readonly FollowupCall[]
  activities: readonly FollowupCrmActivity[]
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
  const groups = new Map<string, { at: number[]; missed: number }>()

  for (const call of input.calls) {
    if (call.direction !== 'inbound' || !call.phoneKey) continue
    const at = call.occurredAt ? Date.parse(call.occurredAt) : Number.NaN
    if (!Number.isFinite(at) || at < from || at > now) continue
    const group = groups.get(call.phoneKey) ?? { at: [], missed: 0 }
    group.at.push(at)
    if (call.outcome === 'missed' || call.outcome === 'voicemail') group.missed += 1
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
    result.push({
      phoneKey,
      masked: maskPhone(phoneKey),
      calls: group.at.length,
      missed: group.missed,
      firstAt: new Date(firstAt).toISOString(),
      lastAt: new Date(lastAt).toISOString(),
    })
  }

  return result
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.phoneKey.localeCompare(b.phoneKey))
    .slice(0, CALL_FOLLOWUP_LIMITS.maxItems)
}
