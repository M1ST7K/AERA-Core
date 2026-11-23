import type { Period } from '@aera/domain'

const DAY_MS = 86_400_000
export const ALLOWED_DAYS = [7, 14, 30, 90] as const

export class PeriodError extends Error {}

// Date.parse normalizes impossible days (Feb 30), 24:00 and locale-specific
// strings. Financial reporting boundaries must be unambiguous ISO calendar dates
// or RFC 3339 instants with an explicit zone, never host-local guesses.
const PERIOD_BOUNDARY = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2}))?$/

function parseBoundary(value: string): number {
  const match = PERIOD_BOUNDARY.exec(value)
  if (!match) throw new PeriodError('invalid range')
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (
    year === 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > monthDays[month - 1]! ||
    (match[4] !== undefined &&
      (Number(match[4]) > 23 || Number(match[5]) > 59 || Number(match[6]) > 59))
  ) {
    throw new PeriodError('invalid range')
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed)) throw new PeriodError('invalid range')
  return parsed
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
    from = parseBoundary(query.from)
    to = parseBoundary(query.to)
    if (to <= from) throw new PeriodError('invalid range')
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
