/**
 * AI Revenue R05: how fast the team answers a client's email on a deal, in business hours.
 * Provider-neutral: the source supplies email metadata only (direction, time, deal link). Subject
 * and body never reach this module, so mail content stays private.
 */

export type MailActivity = {
  id: string
  connectionId: string
  /** The deal the source linked the email to; null = no reliable association. */
  dealRef: string | null
  direction: 'incoming' | 'outgoing'
  at: string
  /**
   * The source marks this incoming email done. Bitrix24 also does that when the manager replies,
   * so it only excludes a thread that got no outgoing reply.
   */
  closedWithoutReply?: boolean
}

export type BusinessHours = {
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  days: number[]
  startHour: number
  endHour: number
}

export type MailSlaPolicy = {
  version: 1
  /** Target first reply time in business minutes. */
  targetMinutes: number
  hours: BusinessHours
}

export const MAIL_SLA_LIMITS = { minMinutes: 5, maxMinutes: 7 * 24 * 60, maxThreads: 200 } as const

export const DEFAULT_MAIL_SLA_POLICY: MailSlaPolicy = {
  version: 1,
  targetMinutes: 120,
  hours: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 18 },
}

export function parseMailSlaPolicy(value: unknown): MailSlaPolicy | null {
  const body =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  if (!body) return null
  const target = body['targetMinutes'] ?? DEFAULT_MAIL_SLA_POLICY.targetMinutes
  if (
    typeof target !== 'number' ||
    !Number.isInteger(target) ||
    target < MAIL_SLA_LIMITS.minMinutes ||
    target > MAIL_SLA_LIMITS.maxMinutes
  )
    return null
  const raw = (body['hours'] ?? DEFAULT_MAIL_SLA_POLICY.hours) as Record<string, unknown> | null
  if (!raw || typeof raw !== 'object') return null
  const days = raw['days']
  const start = raw['startHour']
  const end = raw['endHour']
  const hour = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 24
  if (
    !Array.isArray(days) ||
    days.length === 0 ||
    days.some((day) => typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7) ||
    !hour(start) ||
    !hour(end) ||
    start >= end
  )
    return null
  return {
    version: 1,
    targetMinutes: target,
    hours: {
      days: [...new Set(days as number[])].sort((a, b) => a - b),
      startHour: start,
      endHour: end,
    },
  }
}

const STEP = 15 * 60_000
const WEEKDAY: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }

function localClock(timeZone: string) {
  const format = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  return (at: number) => {
    const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]))
    return {
      day: WEEKDAY[parts['weekday'] ?? ''] ?? 0,
      minute: Number(parts['hour']) * 60 + Number(parts['minute']),
    }
  }
}

/**
 * Business minutes between two instants in the workspace time zone. Walks quarter-hour
 * segments, which every real UTC offset (incl. +5:30, +5:45) aligns with, so the result is exact.
 */
export function businessMinutesBetween(
  from: number,
  to: number,
  hours: BusinessHours,
  timeZone: string,
): number {
  if (!(to > from)) return 0
  const clock = localClock(timeZone)
  const open = hours.startHour * 60
  const close = hours.endHour * 60
  const days = new Set(hours.days)
  let total = 0
  let cursor = from
  while (cursor < to) {
    const next = Math.min(to, (Math.floor(cursor / STEP) + 1) * STEP)
    const local = clock(cursor)
    if (days.has(local.day) && local.minute >= open && local.minute < close) total += next - cursor
    cursor = next
  }
  return Math.round(total / 60_000)
}

/**
 * The instant `minutes` business minutes after `from`. With `hours` null the clock runs 24/7.
 * Walks the same quarter-hour grid as {@link businessMinutesBetween}, so the two agree:
 * businessMinutesBetween(from, addBusinessMinutes(from, m, …), …) === m.
 */
export function addBusinessMinutes(
  from: number,
  minutes: number,
  hours: BusinessHours | null,
  timeZone: string,
): number {
  if (!(minutes > 0)) return from
  if (!hours) return from + minutes * 60_000
  const clock = localClock(timeZone)
  const open = hours.startHour * 60
  const close = hours.endHour * 60
  const days = new Set(hours.days)
  if (!days.size || close <= open) return from + minutes * 60_000
  let left = minutes * 60_000
  let cursor = from
  // A full year of quarter-hours bounds the walk even for a sparse schedule.
  for (let guard = 0; guard < 366 * 96 + 8; guard += 1) {
    const next = (Math.floor(cursor / STEP) + 1) * STEP
    const local = clock(cursor)
    if (days.has(local.day) && local.minute >= open && local.minute < close) {
      const span = next - cursor
      if (span >= left) return cursor + left
      left -= span
    }
    cursor = next
  }
  return cursor + left
}

/** Parses business hours shared by mail SLA and service SLA; null when the shape is wrong. */
export function parseBusinessHours(value: unknown): BusinessHours | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const days = raw['days']
  const start = raw['startHour']
  const end = raw['endHour']
  const hour = (v: unknown): v is number =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 24
  if (
    !Array.isArray(days) ||
    days.length === 0 ||
    days.some((day) => typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7) ||
    !hour(start) ||
    !hour(end) ||
    start >= end
  )
    return null
  return {
    days: [...new Set(days as number[])].sort((a, b) => a - b),
    startHour: start,
    endHour: end,
  }
}

export type MailThreadStatus = 'answered' | 'waiting' | 'excluded'

/**
 * Why an email is left out of the SLA, so the number is not inflated by false positives:
 * `no_deal` the source linked it to no deal; `closed_without_reply` the manager closed it in the
 * source (answered by phone, spam, auto-reply); `deal_closed` the deal was already won or lost.
 */
export type MailExclusion = 'no_deal' | 'closed_without_reply' | 'deal_closed'

export type MailThread = {
  connectionId: string
  dealRef: string | null
  /** The first incoming email still waiting when it arrived; later ones join this thread. */
  incomingId: string
  incomingCount: number
  receivedAt: string
  responseId: string | null
  respondedAt: string | null
  /** Business minutes to the reply, or elapsed so far while waiting; null when excluded. */
  businessMinutes: number | null
  breached: boolean
  status: MailThreadStatus
  exclusion: MailExclusion | null
}

export type MailSlaReport = {
  policy: MailSlaPolicy
  threads: MailThread[]
  answered: number
  /** Answered late plus still waiting past the target. */
  breached: number
  waiting: number
  excluded: number
  /** Median business minutes of answered threads; null without any. */
  medianMinutes: number | null
}

export function computeMailSla(input: {
  activities: readonly MailActivity[]
  policy: MailSlaPolicy
  timeZone: string
  now: Date
  /** `connectionId|dealRef` of deals already won or lost. */
  closedDeals?: ReadonlySet<string>
}): MailSlaReport {
  const now = input.now.getTime()
  const sorted = input.activities
    .map((item) => ({ item, at: Date.parse(item.at) }))
    .filter(({ at }) => Number.isFinite(at) && at <= now)
    .sort((a, b) => a.at - b.at || a.item.id.localeCompare(b.item.id))

  const threads: MailThread[] = []
  const open = new Map<string, { thread: MailThread; at: number; closed: boolean }>()
  const minutes = (from: number, to: number) =>
    businessMinutesBetween(from, to, input.policy.hours, input.timeZone)

  for (const { item, at } of sorted) {
    if (!item.dealRef) {
      if (item.direction === 'incoming') threads.push(excluded(item, at, 'no_deal'))
      continue
    }
    const key = `${item.connectionId}|${item.dealRef}`
    const pending = open.get(key)
    if (item.direction === 'outgoing') {
      // An outgoing email before any client email is outreach, not a reply.
      if (!pending) continue
      const spent = minutes(pending.at, at)
      Object.assign(pending.thread, {
        responseId: item.id,
        respondedAt: new Date(at).toISOString(),
        businessMinutes: spent,
        breached: spent > input.policy.targetMinutes,
        status: 'answered',
      } satisfies Partial<MailThread>)
      open.delete(key)
      continue
    }
    if (input.closedDeals?.has(key)) {
      threads.push(excluded(item, at, 'deal_closed'))
      continue
    }
    if (pending) {
      // A follow-up from the client while waiting is the same question, not a second breach.
      pending.thread.incomingCount += 1
      if (item.closedWithoutReply) pending.closed = true
      continue
    }
    const thread: MailThread = {
      connectionId: item.connectionId,
      dealRef: item.dealRef,
      incomingId: item.id,
      incomingCount: 1,
      receivedAt: new Date(at).toISOString(),
      responseId: null,
      respondedAt: null,
      businessMinutes: null,
      breached: false,
      status: 'waiting',
      exclusion: null,
    }
    threads.push(thread)
    open.set(key, { thread, at, closed: item.closedWithoutReply === true })
  }

  for (const { thread, at, closed } of open.values()) {
    if (closed) {
      // Closed in the source with no email back: answered by phone, spam or an auto-reply.
      thread.status = 'excluded'
      thread.exclusion = 'closed_without_reply'
      continue
    }
    const spent = minutes(at, now)
    thread.businessMinutes = spent
    thread.breached = spent > input.policy.targetMinutes
  }

  const answered = threads.filter((t) => t.status === 'answered')
  const spent = answered
    .map((t) => t.businessMinutes)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b)
  const mid = Math.floor(spent.length / 2)
  const median =
    spent.length === 0
      ? null
      : spent.length % 2 === 1
        ? (spent[mid] as number)
        : Math.round(((spent[mid - 1] as number) + (spent[mid] as number)) / 2)

  return {
    policy: input.policy,
    threads: threads
      .sort(
        (a, b) =>
          Number(b.breached) - Number(a.breached) || b.receivedAt.localeCompare(a.receivedAt),
      )
      .slice(0, MAIL_SLA_LIMITS.maxThreads),
    answered: answered.length,
    breached: threads.filter((t) => t.breached && t.status !== 'excluded').length,
    waiting: threads.filter((t) => t.status === 'waiting').length,
    excluded: threads.filter((t) => t.status === 'excluded').length,
    medianMinutes: median,
  }
}

function excluded(item: MailActivity, at: number, exclusion: MailExclusion): MailThread {
  return {
    connectionId: item.connectionId,
    dealRef: item.dealRef,
    incomingId: item.id,
    incomingCount: 1,
    receivedAt: new Date(at).toISOString(),
    responseId: null,
    respondedAt: null,
    businessMinutes: null,
    breached: false,
    status: 'excluded',
    exclusion,
  }
}
