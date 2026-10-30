/**
 * "A call came in, but no deal followed": inbound calls whose number has no deal in the CRM
 * within N hours. Pure rules; the API loads calls, contacts and deals and delivers the signal.
 */

export const CALL_FOLLOWUP_LIMITS = {
  /** Hours a call is given to turn into a deal before it is reported. */
  defaultHours: 24,
  minHours: 1,
  maxHours: 168,
  /** Calls older than this are not reported any more (a weekly window of fresh leads). */
  lookbackHours: 7 * 24,
  /** A deal created this long before the first call still counts as the client being in work. */
  dealBeforeCallDays: 30,
  /** Own and service numbers the owner excluded. */
  maxExcludedPhones: 50,
  /** Items in one list. */
  maxItems: 50,
} as const

/**
 * A comparable phone key: digits only, Russian numbers brought to 7XXXXXXXXXX (8XXXXXXXXXX and
 * 10-digit 9XXXXXXXXX forms). Short (service) numbers and anything that is not 10–15 digits give
 * null and are never matched or reported.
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

/** `+7 912 ***-**-67`: enough to recognise a number in a messenger, not enough to call it. */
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
 * A party with its normalized phone. `external` is an opaque provider-local CRM reference; it is
 * used only for matching and is never exposed as a cabinet record id.
 */
export type FollowupParty = {
  type: 'contact' | 'company' | 'external'
  id: string
  phoneKey: string
}

export type FollowupDeal = {
  id: string
  createdAt: string
  parties: ReadonlyArray<{ type: 'contact' | 'company' | 'external'; id: string }>
}

export type CallWithoutDeal = {
  phoneKey: string
  masked: string
  /** Inbound calls from this number in the window; repeated calls are one item. */
  calls: number
  missed: number
  firstAt: string
  lastAt: string
  /** The CRM party with this number, if there is one. External refs are kept server-side only. */
  party: { type: 'contact' | 'company' | 'external'; id: string } | null
}

export type CallFollowupInput = {
  calls: readonly FollowupCall[]
  parties: readonly FollowupParty[]
  deals: readonly FollowupDeal[]
  now: Date
  hours?: number
  excludedPhones?: readonly string[]
}

const HOUR = 3_600_000

/** Inbound calls whose number still has no deal once `hours` have passed, newest first. */
export function findCallsWithoutDeal(input: CallFollowupInput): CallWithoutDeal[] {
  const hours = clampHours(input.hours)
  const now = input.now.getTime()
  // A call stays reportable for the lookback window after its deadline, whatever the hours.
  const from = now - (hours + CALL_FOLLOWUP_LIMITS.lookbackHours) * HOUR
  const excluded = new Set(
    (input.excludedPhones ?? []).map(normalizePhone).filter((key): key is string => key !== null),
  )

  const groups = new Map<string, { at: number[]; missed: number }>()
  for (const call of input.calls) {
    if (call.direction !== 'inbound' || !call.phoneKey || excluded.has(call.phoneKey)) continue
    const at = call.occurredAt ? Date.parse(call.occurredAt) : Number.NaN
    if (!Number.isFinite(at) || at < from || at > now) continue
    const group = groups.get(call.phoneKey) ?? { at: [], missed: 0 }
    group.at.push(at)
    if (call.outcome === 'missed' || call.outcome === 'voicemail') group.missed += 1
    groups.set(call.phoneKey, group)
  }

  const partiesByPhone = new Map<string, FollowupParty[]>()
  for (const party of input.parties) {
    const list = partiesByPhone.get(party.phoneKey) ?? []
    list.push(party)
    partiesByPhone.set(party.phoneKey, list)
  }

  const items: CallWithoutDeal[] = []
  for (const [phoneKey, group] of groups) {
    const firstAt = Math.min(...group.at)
    const lastAt = Math.max(...group.at)
    // The number is judged only once its first call has had the full time to become a deal.
    if (firstAt > now - hours * HOUR) continue
    const parties = partiesByPhone.get(phoneKey) ?? []
    const earliest = firstAt - CALL_FOLLOWUP_LIMITS.dealBeforeCallDays * 24 * HOUR
    // A deal created at any time since then counts: a late deal still means the call was handled.
    const hasDeal = input.deals.some((deal) => {
      const created = Date.parse(deal.createdAt)
      if (!Number.isFinite(created) || created < earliest || created > now) return false
      return deal.parties.some((ref) =>
        parties.some((party) => party.type === ref.type && party.id === ref.id),
      )
    })
    if (hasDeal) continue
    const party = parties[0]
    items.push({
      phoneKey,
      masked: maskPhone(phoneKey),
      calls: group.at.length,
      missed: group.missed,
      firstAt: new Date(firstAt).toISOString(),
      lastAt: new Date(lastAt).toISOString(),
      party: party ? { type: party.type, id: party.id } : null,
    })
  }
  return items
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt) || a.phoneKey.localeCompare(b.phoneKey))
    .slice(0, CALL_FOLLOWUP_LIMITS.maxItems)
}

export function clampHours(hours: number | undefined): number {
  if (hours === undefined || !Number.isInteger(hours)) return CALL_FOLLOWUP_LIMITS.defaultHours
  return Math.min(CALL_FOLLOWUP_LIMITS.maxHours, Math.max(CALL_FOLLOWUP_LIMITS.minHours, hours))
}
