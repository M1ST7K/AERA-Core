/**
 * Sales goals and forecast commits (Major 6). Goals are targets people set; progress is always
 * computed from canonical metrics on the server, never typed in. A forecast commit is a person's
 * own call for a period and is stored append-only beside the computed forecast, never mixed in.
 */

export const SALES_GOAL_METRICS = [
  'verified_paid_revenue',
  'net_verified_revenue',
  'completed_outcomes',
] as const
export type SalesGoalMetric = (typeof SALES_GOAL_METRICS)[number]

export const SALES_GOAL_SCOPES = ['workspace', 'user'] as const
export type SalesGoalScope = (typeof SALES_GOAL_SCOPES)[number]

export const SALES_PERIOD_KINDS = ['month', 'quarter'] as const
export type SalesPeriodKind = (typeof SALES_PERIOD_KINDS)[number]

export type SalesGoal = {
  id: string
  workspaceId: string
  metric: SalesGoalMetric
  scope: SalesGoalScope
  /** Set only for scope `user`; always an active member of the workspace when created. */
  ownerUserId: string | null
  periodKind: SalesPeriodKind
  /** First day of the month or quarter, `YYYY-MM-DD`, UTC. */
  periodStart: string
  /** Minor units for money metrics, a count for `completed_outcomes`. */
  target: number
  /** Workspace base currency for money metrics, null for counts. */
  currency: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

export class SalesGoalExistsError extends Error {
  constructor(readonly existingId: string) {
    super('An active goal already exists for this metric, owner and period')
  }
}

export interface SalesGoalStore {
  list(workspaceId: string): Promise<SalesGoal[]>
  get(workspaceId: string, id: string): Promise<SalesGoal | undefined>
  /** Rejects with SalesGoalExistsError when an active goal has the same key. */
  create(goal: SalesGoal): Promise<SalesGoal>
  save(goal: SalesGoal): Promise<SalesGoal>
}

export type ForecastSubmission = {
  id: string
  workspaceId: string
  userId: string
  /** First day of the forecast month, `YYYY-MM-DD`. */
  periodStart: string
  amountMinor: number
  currency: string
  note: string | null
  submittedAt: string
}

export interface ForecastSubmissionStore {
  /** Append-only: a new call never overwrites an earlier one. */
  append(submission: ForecastSubmission): Promise<ForecastSubmission>
  list(workspaceId: string, periodStart: string): Promise<ForecastSubmission[]>
}

export function isSalesGoalMetric(value: unknown): value is SalesGoalMetric {
  return SALES_GOAL_METRICS.includes(value as SalesGoalMetric)
}

export function isSalesGoalScope(value: unknown): value is SalesGoalScope {
  return SALES_GOAL_SCOPES.includes(value as SalesGoalScope)
}

export function isSalesPeriodKind(value: unknown): value is SalesPeriodKind {
  return SALES_PERIOD_KINDS.includes(value as SalesPeriodKind)
}

export function salesGoalIsMoney(metric: SalesGoalMetric): boolean {
  return metric !== 'completed_outcomes'
}

/** The key that may hold only one active goal. */
export function salesGoalKey(
  goal: Pick<SalesGoal, 'metric' | 'scope' | 'ownerUserId' | 'periodStart'>,
) {
  return `${goal.metric}:${goal.scope}:${goal.ownerUserId ?? '-'}:${goal.periodStart}`
}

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
