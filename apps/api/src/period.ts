import type { Period } from '@aera/domain'
import type { AskPeriodPreset } from '@aera/semantic-layer'

const DAY_MS = 86_400_000
export const ALLOWED_DAYS = [7, 14, 30, 90] as const

export class PeriodError extends Error {}

type LocalDate = { year: number; month: number; day: number }

const formatter = (timeZone: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })

function zonedParts(date: Date, timeZone: string) {
  const values = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(date)
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  )
  return {
    year: values['year']!,
    month: values['month']!,
    day: values['day']!,
    hour: values['hour']!,
    minute: values['minute']!,
    second: values['second']!,
  }
}

function zoneOffsetMs(date: Date, timeZone: string): number {
  const parts = zonedParts(date, timeZone)
  const representedAsUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  )
  return representedAsUtc - Math.floor(date.getTime() / 1000) * 1000
}

function localMidnightUtc(local: LocalDate, timeZone: string): Date {
  const wallClock = Date.UTC(local.year, local.month - 1, local.day)
  let instant = new Date(wallClock)
  // Two passes handle offset changes near DST transitions without a timezone dependency.
  for (let pass = 0; pass < 2; pass += 1)
    instant = new Date(wallClock - zoneOffsetMs(instant, timeZone))
  return instant
}

function addLocalDays(local: LocalDate, days: number): LocalDate {
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day + days))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }
}

function monthStart(local: LocalDate, offsetMonths = 0): LocalDate {
  const date = new Date(Date.UTC(local.year, local.month - 1 + offsetMonths, 1))
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: 1 }
}

function weekStart(local: LocalDate): LocalDate {
  const weekday = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay()
  const daysSinceMonday = (weekday + 6) % 7
  return addLocalDays(local, -daysSinceMonday)
}

export function naturalPeriodQuery(
  preset: AskPeriodPreset,
  now: Date,
  timeZone: string,
  requestDays: (typeof ALLOWED_DAYS)[number] = 30,
): { days?: string; from?: string; to?: string } {
  if (preset === 'request_default') return { days: String(requestDays) }
  if (preset === 'last_7_days') return { days: '7' }
  if (preset === 'last_14_days') return { days: '14' }
  if (preset === 'last_30_days') return { days: '30' }
  if (preset === 'last_90_days') return { days: '90' }

  const current = zonedParts(now, timeZone)
  const today: LocalDate = { year: current.year, month: current.month, day: current.day }
  const todayStart = localMidnightUtc(today, timeZone)

  if (preset === 'today') return { from: todayStart.toISOString(), to: now.toISOString() }
  if (preset === 'yesterday') {
    const yesterdayStart = localMidnightUtc(addLocalDays(today, -1), timeZone)
    return { from: yesterdayStart.toISOString(), to: todayStart.toISOString() }
  }

  const thisWeek = weekStart(today)
  const thisWeekStart = localMidnightUtc(thisWeek, timeZone)
  if (preset === 'this_week') return { from: thisWeekStart.toISOString(), to: now.toISOString() }
  if (preset === 'last_week') {
    const previousWeekStart = localMidnightUtc(addLocalDays(thisWeek, -7), timeZone)
    return { from: previousWeekStart.toISOString(), to: thisWeekStart.toISOString() }
  }

  const thisMonthStart = localMidnightUtc(monthStart(today), timeZone)
  if (preset === 'this_month') return { from: thisMonthStart.toISOString(), to: now.toISOString() }
  const previousMonthStart = localMidnightUtc(monthStart(today, -1), timeZone)
  return { from: previousMonthStart.toISOString(), to: thisMonthStart.toISOString() }
}

/**
 * Parses `?days=` or `?from=&to=` into a period plus the equally long preceding comparison
 * period. Periods are bounded by the workspace history entitlement.
 */
export function parsePeriods(
  query: { days?: string | undefined; from?: string | undefined; to?: string | undefined },
  now: Date,
  historyDays: number,
): { period: Period; comparison: Period } {
  let from: number
  let to: number
  if (query.from !== undefined || query.to !== undefined) {
    if (query.from === undefined || query.to === undefined)
      throw new PeriodError('from and to are both required')
    from = Date.parse(query.from)
    to = Date.parse(query.to)
    if (Number.isNaN(from) || Number.isNaN(to) || to <= from) throw new PeriodError('invalid range')
  } else {
    const days = query.days === undefined ? 30 : Number(query.days)
    if (!(ALLOWED_DAYS as readonly number[]).includes(days))
      throw new PeriodError('unsupported days')
    to = now.getTime()
    from = to - days * DAY_MS
  }
  const span = to - from
  if (span > historyDays * DAY_MS || to > now.getTime() + DAY_MS)
    throw new PeriodError('outside history window')
  return {
    period: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
    comparison: { from: new Date(from - span).toISOString(), to: new Date(from).toISOString() },
  }
}
