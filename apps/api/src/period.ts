import type { Period } from '@aera/domain'

const DAY_MS = 86_400_000
export const ALLOWED_DAYS = [7, 14, 30, 90] as const

export class PeriodError extends Error {}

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
