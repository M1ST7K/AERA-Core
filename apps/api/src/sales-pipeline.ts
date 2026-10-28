import type { DealScoreListDto, SalesPipelineDto } from '@aera/contracts/sales'
import {
  readSalesSection,
  salesMonthStart,
  salesPeriodBounds,
  type GoalDocument,
  type VerifiedPaidResolver,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import {
  DEAL_SCORE_MODEL,
  forecastConfidence,
  forecastOpenCategories,
  scoreOpenDeals,
  weightedPipeline,
} from '@aera/metrics'
import { analyzeWorkspace, type WorkspaceAnalysis } from '@aera/semantic-layer'
import { HttpError } from './http'

const MAX_PAGE = 100

function invalid(field: string): never {
  throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'INVALID' })
}

function freshness(seconds: number | null | undefined): string | null {
  return seconds === null || seconds === undefined ? null : `PT${Math.max(0, Math.round(seconds))}S`
}

/**
 * Analysis for `[from, min(to, now))`, empty for a window that has not started. The comparison
 * window is unused by sales reads but required by the analyzer.
 */
function analyzeWindow(repo: WorkspaceRepository, from: string, to: string, now: Date) {
  const end = new Date(
    Math.max(Date.parse(from), Math.min(Date.parse(to), now.getTime())),
  ).toISOString()
  return analyzeWorkspace(repo, { period: { from, to: end }, comparison: { from, to: end }, now })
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

function staleConnections(analysis: WorkspaceAnalysis): Set<string> {
  return new Set(
    analysis.dataQuality.issues.flatMap((issue) =>
      issue.section === 'freshness' && issue.connectionId ? [issue.connectionId] : [],
    ),
  )
}

/** Verified paid revenue from connected payment sources, for goal progress. */
export function verifiedPaidResolver(repo: WorkspaceRepository, now: Date): VerifiedPaidResolver {
  return async (periodStart, periodEnd) => {
    const analysis = await analyzeWindow(repo, periodStart, periodEnd, now)
    const paid = analysis.current.metrics.verified_paid_revenue
    if (!paid || paid.availability === 'unavailable' || paid.value === null)
      return {
        valueMinor: null,
        currency: paid?.currency ?? analysis.workspace.baseCurrency,
        freshness: freshness(paid?.dataFreshnessSeconds),
        reason:
          paid?.unavailableReason === 'SOURCE_NOT_CONNECTED'
            ? 'source_not_connected'
            : 'insufficient_data',
      }
    return {
      valueMinor: paid.value,
      currency: paid.currency ?? analysis.workspace.baseCurrency,
      freshness: freshness(paid.dataFreshnessSeconds),
      reason: null,
    }
  }
}

function monthOf(at: Date): string {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, '0')}-01`
}

export function parsePipelineMonth(value: string | undefined, now: Date) {
  const month = value === undefined ? monthOf(now) : salesMonthStart(value)
  if (!month) invalid('month')
  return { month, bounds: salesPeriodBounds('month', month)! }
}

/**
 * The month's pipeline from synced deals: closed is verified paid in the month, open deals are
 * split by stage and weighted. Manual commits and the team revenue goal sit beside it, never
 * summed into it.
 */
export async function salesPipeline(
  repo: WorkspaceRepository,
  input: { month: string; bounds: { from: string; to: string }; now: Date },
): Promise<SalesPipelineDto> {
  const { month, bounds, now } = input
  const analysis = await analyzeWindow(repo, bounds.from, bounds.to, now)
  const manual = await repo.runSales(async (writer) => ({
    forecast: await readSalesSection(
      writer,
      {
        section: 'forecast',
        kind: null,
        cursor: null,
        q: null,
        status: null,
        ownerId: null,
        periodStart: bounds.from,
        periodEnd: bounds.to,
        limit: 1,
      },
      now.toISOString(),
    ),
    goals: await readSalesSection(
      writer,
      {
        section: 'goals',
        kind: null,
        cursor: null,
        q: null,
        status: null,
        ownerId: null,
        periodStart: bounds.from,
        periodEnd: bounds.to,
        limit: 1,
      },
      now.toISOString(),
    ),
  }))
  const currency = analysis.workspace.baseCurrency
  const outcomes = analysis.current.resolution?.outcomes ?? []
  const paid = analysis.current.metrics.verified_paid_revenue
  const paidAvailable = !!paid && paid.availability !== 'unavailable' && paid.value !== null
  const outcomeSource = hasOutcomeSource(analysis)
  const open = forecastOpenCategories(outcomes)
  const pipeline = weightedPipeline(outcomes, now)
  const closedCount = outcomes.filter(
    (outcome) =>
      outcome.state === 'completed' &&
      outcome.payments.some(
        (payment) =>
          payment.record.occurredAt >= bounds.from && payment.record.occurredAt < bounds.to,
      ),
  ).length
  const categories: SalesPipelineDto['categories'] = [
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
      missingValues: outcomeSource ? category.missingValueCount : 0,
    })),
  ]
  const openWeighted = outcomeSource ? pipeline.weightedMinor : 0
  const forecast =
    (!paidAvailable && !outcomeSource) || openWeighted === null
      ? null
      : (paidAvailable ? paid.value! : 0) + openWeighted
  const degraded =
    !paidAvailable || paid.availability === 'degraded' || pipeline.missingValueCount > 0

  // The team revenue goal for exactly this month, from the goals the sales section stores.
  const goal = (manual.goals.goals ?? [])
    .map((entry) => entry.goal as GoalDocument)
    .find(
      (row) =>
        row.metric === 'verified_paid_revenue' &&
        row.scope === 'team' &&
        row.status === 'active' &&
        row.periodStart === bounds.from &&
        row.periodEnd === bounds.to &&
        row.amountMinor !== null &&
        (row.currency === null || row.currency === currency),
    )

  // Latest manual commit per person in the base currency; older calls stay in history.
  const latest = new Map<
    string,
    { id: string; amountMinor: number; note: string | null; at: string; ownerId: string }
  >()
  for (const commit of manual.forecast.forecast?.manualCommits ?? []) {
    if (commit.amountMinor === null || commit.currency !== currency) continue
    const ownerId = commit.ownerId ?? 'unknown'
    const previous = latest.get(ownerId)
    if (!previous || previous.at <= commit.freshness!)
      latest.set(ownerId, {
        id: commit.id,
        amountMinor: commit.amountMinor,
        note: commit.note,
        at: commit.freshness ?? '',
        ownerId,
      })
  }
  const commits = [...latest.values()].sort((a, b) => b.at.localeCompare(a.at))

  const limitations: SalesPipelineDto['limitations'] = []
  limitations.push(outcomeSource ? 'NO_CLOSE_DATE' : 'NO_OUTCOME_SOURCE')
  if (!paidAvailable) limitations.push('NO_PAYMENT_SOURCE')

  return {
    month,
    period: bounds,
    currency,
    categories,
    forecast,
    availability: forecast === null ? 'unavailable' : degraded ? 'degraded' : 'available',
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
    goal: goal ? { id: goal.id, name: goal.name, target: goal.amountMinor! } : null,
    gap: goal && forecast !== null ? forecast - goal.amountMinor! : null,
    commits: commits.map((row) => ({
      id: row.id,
      userId: row.ownerId,
      amount: row.amountMinor,
      note: row.note,
      committedAt: row.at,
    })),
    committedTotal: commits.length ? commits.reduce((sum, row) => sum + row.amountMinor, 0) : null,
    evidence: {
      dealCount: outcomeSource ? pipeline.dealCount : 0,
      staleOpen: outcomeSource ? pipeline.staleOpenCount : 0,
      missingValues: outcomeSource ? pipeline.missingValueCount : 0,
      freshness: freshness(paid?.dataFreshnessSeconds),
    },
    limitations,
  }
}

export async function dealScores(
  repo: WorkspaceRepository,
  input: { limit: string | undefined; cursor: string | undefined; now: Date },
): Promise<DealScoreListDto> {
  const limit = input.limit === undefined ? 25 : Number(input.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) invalid('limit')
  const offset = input.cursor === undefined ? 0 : Number(input.cursor)
  if (!Number.isInteger(offset) || offset < 0) invalid('cursor')
  const { now } = input
  const analysis = await analyzeWindow(
    repo,
    monthOf(now) + 'T00:00:00.000Z',
    now.toISOString(),
    now,
  )
  const stale = staleConnections(analysis)
  const scores = scoreOpenDeals(analysis.current.resolution?.outcomes ?? [], {
    now,
    staleConnectionIds: stale,
  })
  const noSource = !hasOutcomeSource(analysis)
  return {
    model: DEAL_SCORE_MODEL,
    availability: noSource ? 'unavailable' : stale.size > 0 ? 'degraded' : 'available',
    unavailableReason: noSource ? 'SOURCE_NOT_CONNECTED' : null,
    calculatedAt: now.toISOString(),
    total: scores.length,
    items: scores.slice(offset, offset + limit).map((score) => ({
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
  }
}
