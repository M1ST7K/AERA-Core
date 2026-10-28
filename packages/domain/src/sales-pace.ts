/**
 * Pace and period helpers for sales goals and the pipeline forecast. Progress is always computed
 * from records or canonical metrics on the server; these helpers only place it against time.
 */

export type SalesPeriodKind = 'month' | 'quarter'

const PERIOD_START = /^(\d{4})-(\d{2})-01$/

/** UTC bounds `[from, to)` of a goal period, or null when the start is not a valid period start. */
export function salesPeriodBounds(
  kind: SalesPeriodKind,
  periodStart: string,
): { from: string; to: string } | null {
  const match = PERIOD_START.exec(periodStart)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2]) - 1
  if (month < 0 || month > 11) return null
  if (kind === 'quarter' && month % 3 !== 0) return null
  const months = kind === 'quarter' ? 3 : 1
  return {
    from: new Date(Date.UTC(year, month, 1)).toISOString(),
    to: new Date(Date.UTC(year, month + months, 1)).toISOString(),
  }
}

/** `YYYY-MM` → `YYYY-MM-01`, or null. */
export function salesMonthStart(month: string): string | null {
  const match = /^(\d{4})-(\d{2})$/.exec(month)
  if (!match) return null
  const start = `${match[1]}-${match[2]}-01`
  return salesPeriodBounds('month', start) ? start : null
}

export type SalesGoalPace = 'ahead' | 'on_track' | 'behind'

/**
 * Linear pace: where the actual should be by `now` if the target is spread evenly over the
 * period. Within ±10 % of that is on track. Unknown actual stays unknown.
 */
export function salesGoalPace(input: {
  target: number
  actual: number | null
  from: string
  to: string
  now: Date
}): { expectedByNow: number; attainment: number | null; pace: SalesGoalPace | null } {
  const from = Date.parse(input.from)
  const to = Date.parse(input.to)
  const elapsed = Math.min(1, Math.max(0, (input.now.getTime() - from) / (to - from)))
  const expectedByNow = Math.round(input.target * elapsed)
  if (input.actual === null) return { expectedByNow, attainment: null, pace: null }
  const attainment = input.target > 0 ? input.actual / input.target : null
  if (expectedByNow === 0)
    return { expectedByNow, attainment, pace: input.actual > 0 ? 'ahead' : 'on_track' }
  const ratio = input.actual / expectedByNow
  const pace = ratio > 1.1 ? 'ahead' : ratio >= 0.9 ? 'on_track' : 'behind'
  return { expectedByNow, attainment, pace }
}
