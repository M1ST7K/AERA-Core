import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  DealScoreListDto,
  ForecastSubmissionDto,
  SalesForecastDto,
  SalesGoalDto,
  SalesGoalListDto,
  SalesGoalProgressDto,
} from '@aera/contracts/sales'
import {
  isSalesGoalMetric,
  isSalesGoalScope,
  isSalesPeriodKind,
  SalesGoalExistsError,
  salesGoalIsMoney,
  salesGoalPace,
  salesMonthStart,
  salesPeriodBounds,
  workspaceRoleHasPermission,
  type ForecastSubmissionStore,
  type MetricResult,
  type SalesGoal,
  type SalesGoalStore,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import {
  DEAL_SCORE_MODEL,
  forecastConfidence,
  forecastOpenCategories,
  scoreOpenDeals,
  weightedPipeline,
} from '@aera/metrics'
import { analyzeWorkspace, type WorkspaceAnalysis } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'

export type SalesRouteDeps = {
  auth: AuthService
  store: TenantStore
  goals: SalesGoalStore
  submissions: ForecastSubmissionStore
  now?: () => Date
}

const MAX_TARGET = 2_000_000_000
const MAX_NOTE = 500
const MAX_PAGE = 100

function invalid(field: string, code = 'INVALID'): never {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: code })
}

function freshness(seconds: number | null | undefined): string | null {
  return seconds === null || seconds === undefined ? null : `PT${Math.max(0, Math.round(seconds))}S`
}

function monthOf(at: Date): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-01`
}

async function access(
  c: Context<Env>,
  deps: SalesRouteDeps,
  permission: WorkspacePermission,
): Promise<{ userId: string; repo: WorkspaceRepository; canManage: boolean }> {
  const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
  c.set('userId', userId)
  const workspaceId = c.req.param('workspaceId')
  const membership = (await deps.store.listMemberships(userId)).find(
    (candidate) => candidate.workspaceId === workspaceId,
  )
  if (!workspaceId || !membership || membership.status !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  if (!workspaceRoleHasPermission(membership.role, permission))
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  const repo = await deps.store.forWorkspace(workspaceId)
  const workspace = await repo.getWorkspace()
  if ((workspace.status ?? 'active') !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  return {
    userId,
    repo,
    canManage: workspaceRoleHasPermission(membership.role, 'goals.manage'),
  }
}

/**
 * Analysis for `[from, min(to, now))`, empty for a period that has not started. The comparison
 * window is unused here but required.
 */
function analyzeWindow(repo: WorkspaceRepository, from: string, to: string, now: Date) {
  const end = new Date(
    Math.max(Date.parse(from), Math.min(Date.parse(to), now.getTime())),
  ).toISOString()
  return analyzeWorkspace(repo, { period: { from, to: end }, comparison: { from, to: end }, now })
}

function goalProgress(
  goal: SalesGoal,
  bounds: { from: string; to: string },
  analysis: WorkspaceAnalysis | null,
  now: Date,
): SalesGoalProgressDto {
  const unknown = (
    reason: SalesGoalProgressDto['unavailableReason'],
    fresh: string | null = null,
  ): SalesGoalProgressDto => ({
    actual: null,
    ...salesGoalPace({ target: goal.target, actual: null, ...bounds, now }),
    availability: 'unavailable',
    unavailableReason: reason,
    freshness: fresh,
  })
  // Synced deals carry no AERA user yet, so a person's share cannot be computed honestly.
  if (goal.scope === 'user') return unknown('OWNER_NOT_MAPPED')
  if (!analysis) return unknown('INSUFFICIENT_DATA')
  const metric: MetricResult | undefined = analysis.current.metrics[goal.metric]
  if (!metric || metric.availability === 'unavailable' || metric.value === null)
    return unknown(
      metric?.unavailableReason === 'SOURCE_NOT_CONNECTED'
        ? 'SOURCE_NOT_CONNECTED'
        : 'INSUFFICIENT_DATA',
      freshness(metric?.dataFreshnessSeconds),
    )
  if (salesGoalIsMoney(goal.metric) && metric.currency && metric.currency !== goal.currency)
    return unknown('INSUFFICIENT_DATA', freshness(metric.dataFreshnessSeconds))
  return {
    actual: metric.value,
    ...salesGoalPace({ target: goal.target, actual: metric.value, ...bounds, now }),
    availability: metric.availability === 'degraded' ? 'degraded' : 'available',
    unavailableReason: null,
    freshness: freshness(metric.dataFreshnessSeconds),
  }
}

async function goalDtos(
  repo: WorkspaceRepository,
  goals: SalesGoal[],
  now: Date,
): Promise<SalesGoalDto[]> {
  const analyses = new Map<string, Promise<WorkspaceAnalysis | null>>()
  return Promise.all(
    goals.map(async (goal) => {
      const bounds = salesPeriodBounds(goal.periodKind, goal.periodStart)!
      const key = `${bounds.from}/${bounds.to}`
      if (!analyses.has(key))
        analyses.set(
          key,
          Date.parse(bounds.from) >= now.getTime()
            ? Promise.resolve(null)
            : analyzeWindow(repo, bounds.from, bounds.to, now),
        )
      const analysis = await analyses.get(key)!
      return {
        id: goal.id,
        metric: goal.metric,
        scope: goal.scope,
        ownerUserId: goal.ownerUserId,
        periodKind: goal.periodKind,
        periodStart: goal.periodStart,
        period: bounds,
        target: goal.target,
        currency: goal.currency,
        createdBy: goal.createdBy,
        createdAt: goal.createdAt,
        updatedAt: goal.updatedAt,
        progress: goalProgress(goal, bounds, analysis, now),
      }
    }),
  )
}

function parseTarget(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > MAX_TARGET)
    invalid('target')
  return value as number
}

function parseMonth(value: string | undefined, now: Date): string {
  if (value === undefined) return monthOf(now)
  const start = salesMonthStart(value)
  if (!start) invalid('month')
  return start
}

function overlaps(a: { from: string; to: string }, b: { from: string; to: string }) {
  return a.from < b.to && b.from < a.to
}

export function registerSalesRoutes(app: Hono<Env>, deps: SalesRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  app.get('/workspaces/:workspaceId/goals', async (c) => {
    const { repo, canManage } = await access(c, deps, 'analytics.read')
    const at = now()
    const month = parseMonth(c.req.query('month'), at)
    const monthBounds = salesPeriodBounds('month', month)!
    const goals = (await deps.goals.list(repo.workspaceId)).filter(
      (goal) =>
        goal.archivedAt === null &&
        overlaps(salesPeriodBounds(goal.periodKind, goal.periodStart)!, monthBounds),
    )
    return c.json<SalesGoalListDto>({
      month,
      canManage,
      items: await goalDtos(repo, goals, at),
    })
  })

  app.post('/workspaces/:workspaceId/goals', async (c) => {
    const { userId, repo } = await access(c, deps, 'goals.manage')
    const body = await jsonObject(c)
    const metric = body['metric']
    const scope = body['scope']
    const periodKind = body['periodKind']
    const periodStart = body['periodStart']
    if (!isSalesGoalMetric(metric)) invalid('metric')
    if (!isSalesGoalScope(scope)) invalid('scope')
    if (!isSalesPeriodKind(periodKind)) invalid('periodKind')
    if (typeof periodStart !== 'string' || !salesPeriodBounds(periodKind, periodStart))
      invalid('periodStart')
    const target = parseTarget(body['target'])
    let ownerUserId: string | null = null
    if (scope === 'user') {
      const owner = body['ownerUserId']
      if (typeof owner !== 'string') invalid('ownerUserId', 'REQUIRED')
      const member = (await deps.store.listMemberships(owner)).find(
        (row) => row.workspaceId === repo.workspaceId && row.status === 'active',
      )
      if (!member) invalid('ownerUserId', 'NOT_A_MEMBER')
      ownerUserId = owner
    } else if (body['ownerUserId'] !== undefined && body['ownerUserId'] !== null) {
      invalid('ownerUserId', 'UNSUPPORTED')
    }
    const workspace = await repo.getWorkspace()
    const at = now()
    const goal: SalesGoal = {
      id: `goal_${randomUUID()}`,
      workspaceId: repo.workspaceId,
      metric,
      scope,
      ownerUserId,
      periodKind,
      periodStart,
      target,
      currency: salesGoalIsMoney(metric) ? workspace.baseCurrency : null,
      createdBy: userId,
      createdAt: at.toISOString(),
      updatedAt: at.toISOString(),
      archivedAt: null,
    }
    try {
      await deps.goals.create(goal)
    } catch (error) {
      if (error instanceof SalesGoalExistsError)
        throw new HttpError(409, 'GOAL_EXISTS', 'errors.conflict', { goalId: error.existingId })
      throw error
    }
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'goal_created',
      targetType: 'sales_goal',
      targetId: goal.id,
      at: goal.createdAt,
      details: {
        metric,
        scope,
        ownerUserId,
        periodKind,
        periodStart,
        target,
        currency: goal.currency,
      },
    })
    const [dto] = await goalDtos(repo, [goal], at)
    return c.json<SalesGoalDto>(dto!, 201)
  })

  app.patch('/workspaces/:workspaceId/goals/:goalId', async (c) => {
    const { userId, repo } = await access(c, deps, 'goals.manage')
    const body = await jsonObject(c)
    for (const key of Object.keys(body)) if (key !== 'target') invalid(key, 'UNSUPPORTED')
    const target = parseTarget(body['target'])
    const goal = await deps.goals.get(repo.workspaceId, c.req.param('goalId'))
    if (!goal || goal.archivedAt !== null)
      throw new HttpError(404, 'GOAL_NOT_FOUND', 'errors.notFound')
    const at = now()
    const updated = { ...goal, target, updatedAt: at.toISOString() }
    await deps.goals.save(updated)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'goal_updated',
      targetType: 'sales_goal',
      targetId: goal.id,
      at: updated.updatedAt,
      details: { field: 'target', before: goal.target, after: target },
    })
    const [dto] = await goalDtos(repo, [updated], at)
    return c.json<SalesGoalDto>(dto!)
  })

  app.delete('/workspaces/:workspaceId/goals/:goalId', async (c) => {
    const { userId, repo } = await access(c, deps, 'goals.manage')
    const goal = await deps.goals.get(repo.workspaceId, c.req.param('goalId'))
    if (!goal || goal.archivedAt !== null)
      throw new HttpError(404, 'GOAL_NOT_FOUND', 'errors.notFound')
    const at = now().toISOString()
    await deps.goals.save({ ...goal, archivedAt: at, updatedAt: at })
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'goal_archived',
      targetType: 'sales_goal',
      targetId: goal.id,
      at,
      details: { metric: goal.metric, periodStart: goal.periodStart, target: goal.target },
    })
    return c.body(null, 204)
  })

  app.get('/workspaces/:workspaceId/forecast', async (c) => {
    const { repo } = await access(c, deps, 'analytics.read')
    const at = now()
    const month = parseMonth(c.req.query('month'), at)
    const bounds = salesPeriodBounds('month', month)!
    const [analysis, goals, submissions] = await Promise.all([
      analyzeWindow(repo, bounds.from, bounds.to, at),
      deps.goals.list(repo.workspaceId),
      deps.submissions.list(repo.workspaceId, month),
    ])
    return c.json<SalesForecastDto>(
      projectForecast({ analysis, month, bounds, goals, submissions, now: at }),
    )
  })

  app.post('/workspaces/:workspaceId/forecast/submissions', async (c) => {
    const { userId, repo } = await access(c, deps, 'analytics.read')
    const body = await jsonObject(c)
    for (const key of Object.keys(body))
      if (!['month', 'amount', 'note'].includes(key)) invalid(key, 'UNSUPPORTED')
    if (typeof body['month'] !== 'string') invalid('month', 'REQUIRED')
    const month = parseMonth(body['month'], now())
    const amount = body['amount']
    if (!Number.isInteger(amount) || (amount as number) < 0 || (amount as number) > MAX_TARGET)
      invalid('amount')
    const note = body['note']
    if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > MAX_NOTE))
      invalid('note')
    const workspace = await repo.getWorkspace()
    const submission = {
      id: `fcs_${randomUUID()}`,
      workspaceId: repo.workspaceId,
      userId,
      periodStart: month,
      amountMinor: amount as number,
      currency: workspace.baseCurrency,
      note: typeof note === 'string' && note.trim() ? note.trim() : null,
      submittedAt: now().toISOString(),
    }
    await deps.submissions.append(submission)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'forecast_submitted',
      targetType: 'forecast_submission',
      targetId: submission.id,
      at: submission.submittedAt,
      details: { month, amount: submission.amountMinor, currency: submission.currency },
    })
    return c.json<ForecastSubmissionDto>(submissionDto(submission), 201)
  })

  app.get('/workspaces/:workspaceId/deal-scores', async (c) => {
    const { repo } = await access(c, deps, 'analytics.read')
    const at = now()
    const limitRaw = c.req.query('limit')
    const limit = limitRaw === undefined ? 25 : Number(limitRaw)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) invalid('limit')
    const cursorRaw = c.req.query('cursor')
    const offset = cursorRaw === undefined ? 0 : Number(cursorRaw)
    if (!Number.isInteger(offset) || offset < 0) invalid('cursor')
    const month = monthOf(at)
    const analysis = await analyzeWindow(repo, month, at.toISOString(), at)
    const staleConnectionIds = new Set(
      analysis.dataQuality.issues.flatMap((issue) =>
        issue.section === 'freshness' && issue.connectionId ? [issue.connectionId] : [],
      ),
    )
    const scores = scoreOpenDeals(analysis.current.resolution?.outcomes ?? [], {
      now: at,
      staleConnectionIds,
    })
    const page = scores.slice(offset, offset + limit)
    const noSource = !hasOutcomeSource(analysis)
    return c.json<DealScoreListDto>({
      model: DEAL_SCORE_MODEL,
      availability: noSource
        ? 'unavailable'
        : staleConnectionIds.size > 0
          ? 'degraded'
          : 'available',
      unavailableReason: noSource ? 'SOURCE_NOT_CONNECTED' : null,
      calculatedAt: at.toISOString(),
      total: scores.length,
      items: page.map((score) => ({
        outcomeId: score.outcomeId,
        label: score.label,
        externalId: score.externalId,
        state: score.state,
        category: score.category,
        expectedValue: score.expectedValueMinor,
        currency: analysis.workspace.baseCurrency,
        connectionId: score.connectionId,
        lastChangeAt: score.lastChangeAt,
        ageDays: score.ageDays,
        score: score.score,
        band: score.band,
        factors: score.factors,
      })),
      nextCursor: offset + limit < scores.length ? String(offset + limit) : null,
    })
  })
}

function hasOutcomeSource(analysis: WorkspaceAnalysis): boolean {
  const completed = analysis.current.metrics.completed_outcomes
  return (
    !!completed &&
    !(
      completed.availability === 'unavailable' &&
      completed.unavailableReason === 'SOURCE_NOT_CONNECTED'
    )
  )
}

function submissionDto(row: {
  id: string
  userId: string
  amountMinor: number
  currency: string
  note: string | null
  submittedAt: string
}): ForecastSubmissionDto {
  return {
    id: row.id,
    userId: row.userId,
    amount: row.amountMinor,
    currency: row.currency,
    note: row.note,
    submittedAt: row.submittedAt,
  }
}

export function projectForecast(input: {
  analysis: WorkspaceAnalysis
  month: string
  bounds: { from: string; to: string }
  goals: SalesGoal[]
  submissions: Array<{
    id: string
    userId: string
    amountMinor: number
    currency: string
    note: string | null
    submittedAt: string
  }>
  now: Date
}): SalesForecastDto {
  const { analysis } = input
  const currency = analysis.workspace.baseCurrency
  const outcomes = analysis.current.resolution?.outcomes ?? []
  const paid = analysis.current.metrics.verified_paid_revenue
  const paidAvailable = !!paid && paid.availability !== 'unavailable' && paid.value !== null
  const outcomeSource = hasOutcomeSource(analysis)
  const open = forecastOpenCategories(outcomes)
  const pipeline = weightedPipeline(outcomes, input.now)
  const closedCount = outcomes.filter(
    (outcome) =>
      outcome.state === 'completed' &&
      outcome.payments.some(
        (payment) =>
          payment.record.occurredAt >= input.bounds.from &&
          payment.record.occurredAt < input.bounds.to,
      ),
  ).length
  const categories: SalesForecastDto['categories'] = [
    {
      key: 'closed',
      count: closedCount,
      amount: paidAvailable ? paid.value : null,
      weighted: paidAvailable ? paid.value : null,
      missingValues: 0,
    },
    ...open.map((category) => ({
      key: category.key,
      count: outcomeSource ? category.count : 0,
      amount: outcomeSource ? category.amountMinor : null,
      weighted: outcomeSource ? category.weightedMinor : null,
      missingValues: category.missingValueCount,
    })),
  ]
  const openWeighted = !outcomeSource ? 0 : pipeline.weightedMinor
  const forecast =
    !paidAvailable && !outcomeSource
      ? null
      : openWeighted === null
        ? null
        : (paidAvailable ? paid.value! : 0) + openWeighted
  const degraded =
    paid?.availability === 'degraded' || pipeline.missingValueCount > 0 || !paidAvailable
  const goal = input.goals.find(
    (row) =>
      row.archivedAt === null &&
      row.scope === 'workspace' &&
      row.metric === 'verified_paid_revenue' &&
      row.periodKind === 'month' &&
      row.periodStart === input.month &&
      row.currency === currency,
  )
  const latest = new Map<string, (typeof input.submissions)[number]>()
  for (const row of input.submissions) {
    if (row.currency !== currency) continue
    const previous = latest.get(row.userId)
    if (!previous || previous.submittedAt <= row.submittedAt) latest.set(row.userId, row)
  }
  const submissions = [...latest.values()]
    .sort((a, b) => b.submittedAt.localeCompare(a.submittedAt))
    .map(submissionDto)
  const limitations: SalesForecastDto['limitations'] = []
  if (outcomeSource) limitations.push('NO_CLOSE_DATE')
  else limitations.push('NO_OUTCOME_SOURCE')
  if (!paidAvailable) limitations.push('NO_PAYMENT_SOURCE')
  return {
    month: input.month,
    period: input.bounds,
    currency,
    categories,
    forecast,
    availability: forecast === null ? 'unavailable' : degraded ? 'degraded' : 'available',
    goal: goal ? { id: goal.id, target: goal.target } : null,
    gap: goal && forecast !== null ? forecast - goal.target : null,
    confidence: forecastConfidence({
      paidAvailable,
      pipeline,
      coverage:
        analysis.current.metrics.revenue_attribution_coverage?.availability === 'unavailable'
          ? null
          : (analysis.current.metrics.revenue_attribution_coverage?.value ?? null),
      freshnessSeconds: paid?.dataFreshnessSeconds ?? null,
      unmatchedPayments: analysis.current.unmatchedPaymentCount ?? 0,
    }),
    submissions,
    submittedTotal: submissions.length
      ? submissions.reduce((sum, row) => sum + row.amount, 0)
      : null,
    evidence: {
      dealCount: outcomeSource ? pipeline.dealCount : 0,
      staleOpen: outcomeSource ? pipeline.staleOpenCount : 0,
      missingValues: outcomeSource ? pipeline.missingValueCount : 0,
      freshness: freshness(paid?.dataFreshnessSeconds),
    },
    limitations,
  }
}
