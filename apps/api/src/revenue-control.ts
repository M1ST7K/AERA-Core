import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  InsightFeedbackResponseDto,
  RevenueControlActivationDto,
  RevenueControlAttentionItemDto,
  RevenueControlCheckoutDto,
  RevenueControlEvidenceDto,
  RevenueControlMoneyFactDto,
  RevenueControlProjectionDto,
} from '@aera/contracts/revenue-control'
import {
  freeAiAllowance,
  resolveEffectiveAccess,
  workspaceRoleHasPermission,
  type AiRequestMeter,
  type AuditEntry,
  type BillingReader,
  type FirstRevenueBriefLifecycle,
  type FreeAccessLifecycle,
  type MetricResult,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import {
  analyzeWorkspace,
  defaultPeriods,
  rankInsights,
  type WorkspaceAnalysis,
} from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import {
  ensureFirstRevenueBriefLifecycle,
  markFirstRevenueBriefViewed,
} from './first-revenue-brief'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'

export type RevenueControlCheckoutSource =
  | RevenueControlCheckoutDto
  | null
  | ((workspace: { baseCurrency: string }) => RevenueControlCheckoutDto | null)

export function resolveRevenueControlCheckout(
  source: RevenueControlCheckoutSource | undefined,
  workspace: { baseCurrency: string },
): RevenueControlCheckoutDto | null {
  if (typeof source === 'function') return source(workspace)
  return source ?? null
}

export type RevenueControlRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingReader
  aiRequests?: AiRequestMeter
  freeAccess?: FreeAccessLifecycle
  checkout?: RevenueControlCheckoutSource
  now?: () => Date
}

function freshness(seconds: number | null): string | null {
  return seconds === null ? null : `PT${Math.max(0, Math.round(seconds))}S`
}

function moneyFact(
  analysis: WorkspaceAnalysis,
  metricKey:
    | 'verified_paid_revenue'
    | 'expected_revenue'
    | 'committed_revenue'
    | 'net_verified_revenue'
    | 'refunded_revenue'
    | 'attributed_verified_revenue',
): RevenueControlMoneyFactDto {
  const current = analysis.current.metrics[metricKey]
  const comparison = analysis.comparison.metrics[metricKey]
  return {
    value: current.availability === 'unavailable' ? null : current.value,
    currency: current.currency ?? analysis.workspace.baseCurrency,
    comparison: comparison.availability === 'unavailable' ? null : comparison.value,
    availability: current.availability,
  }
}

function unattributedFact(analysis: WorkspaceAnalysis): RevenueControlMoneyFactDto {
  const verified = moneyFact(analysis, 'verified_paid_revenue')
  const attributed = moneyFact(analysis, 'attributed_verified_revenue')
  if (verified.availability === 'unavailable' || attributed.availability === 'unavailable') {
    return {
      value: null,
      currency: verified.currency ?? attributed.currency,
      comparison: null,
      availability: 'unavailable',
    }
  }
  const availability =
    verified.availability === 'degraded' || attributed.availability === 'degraded'
      ? 'degraded'
      : 'available'
  return {
    value: Math.max(0, (verified.value ?? 0) - (attributed.value ?? 0)),
    currency: verified.currency,
    comparison:
      verified.comparison === null || attributed.comparison === null
        ? null
        : Math.max(0, verified.comparison - attributed.comparison),
    availability,
  }
}

function evidenceDto(
  analysis: WorkspaceAnalysis,
  projected: NonNullable<WorkspaceAnalysis['insightEvidence'][string]>[number],
): RevenueControlEvidenceDto {
  const metric = (analysis.current.metrics as Record<string, MetricResult>)[projected.metric]
  return {
    metricKey: projected.metric,
    unit: metric?.unit ?? null,
    currency:
      metric?.unit === 'money' ? (metric.currency ?? analysis.workspace.baseCurrency) : null,
    current: projected.current,
    comparison: projected.comparison,
    delta: projected.delta,
    periodFrom: projected.period.from,
    periodTo: projected.period.to,
    sources: [...projected.source],
    trust: projected.trust,
    freshness: freshness(projected.freshnessSeconds),
    coverage: projected.coverage,
    calculationVersion: String(projected.calculationVersion),
    dataQualityIssues: [...projected.dataQualityIssues],
    limitations: [...projected.limitations],
  }
}

function evidenceItemsFor(
  analysis: WorkspaceAnalysis,
  insightId: string,
): RevenueControlEvidenceDto[] {
  return (analysis.insightEvidence[insightId] ?? []).map((item) => evidenceDto(analysis, item))
}

function attention(analysis: WorkspaceAnalysis): RevenueControlAttentionItemDto[] {
  return rankInsights(analysis.insights)
    .slice(0, 3)
    .map((insight) => {
      const evidenceItems = evidenceItemsFor(analysis, insight.id)
      const evidence = evidenceItems[0] ?? null
      const affected = insight.affected
        .map((item) => `${item.kind}:${item.id}`)
        .sort()
        .join('|')
      return {
        id: insight.id,
        fingerprint: `${insight.type}:${insight.calculationVersion}:${affected}`,
        severity: insight.severity,
        title: insight.titleKey,
        claimClass: 'observation',
        trust: insight.trust,
        freshness: evidence?.freshness ?? null,
        action: insight.nextView,
        evidence,
        evidenceItems,
      }
    })
}

function firstBriefUi(
  analysis: WorkspaceAnalysis,
  lifecycle: FirstRevenueBriefLifecycle,
): RevenueControlProjectionDto['firstBrief']['ui'] {
  const business = analysis.connections.filter((connection) => connection.kind === 'business')
  if (business.length === 0) return 'no_source'
  if (lifecycle.state === 'SYNCING') return 'initial_sync'
  if (lifecycle.state === 'NOT_READY') {
    if (
      business.every((connection) =>
        ['degraded', 'action_required', 'rate_limited'].includes(connection.health.status),
      )
    )
      return 'source_error'
    if (business.some((connection) => connection.health.status === 'syncing')) return 'initial_sync'
    return 'checking_data'
  }
  if (lifecycle.state === 'READY' && analysis.insights.length === 0) return 'generating'
  const blockingQuality = analysis.dataQuality.issues.some(
    (issue) => issue.severity === 'critical' || issue.severity === 'high',
  )
  return blockingQuality ? 'partial' : 'ready'
}

export function activationFromAudit(audit: readonly AuditEntry[]): RevenueControlActivationDto {
  const firstValidSync = audit.some((entry) => entry.action === 'first_revenue_brief_generated')
  const firstRevenueBriefViewed = audit.some(
    (entry) => entry.action === 'first_revenue_brief_viewed',
  )
  return {
    sourceConnected: firstValidSync,
    firstValidSync,
    firstRevenueBriefViewed,
    activated: firstValidSync && firstRevenueBriefViewed,
  }
}

export function projectRevenueControl(input: {
  analysis: WorkspaceAnalysis
  lifecycle: FirstRevenueBriefLifecycle
  freeAllowance: RevenueControlProjectionDto['freeAiAllowance']
  checkout: RevenueControlCheckoutDto | null
}): RevenueControlProjectionDto {
  const { analysis, lifecycle } = input
  const ranked = attention(analysis)
  const headlineInsight = ranked[0]
  const paidFreshness = analysis.current.metrics.verified_paid_revenue.dataFreshnessSeconds
  const expectedFreshness = analysis.current.metrics.expected_revenue.dataFreshnessSeconds
  const coverageMetric = analysis.current.metrics.revenue_attribution_coverage
  const criticalIssues = analysis.dataQuality.issues.filter(
    (issue) => issue.severity === 'critical' || issue.severity === 'high',
  ).length
  const connectionNames = new Map(
    analysis.connections.map((connection) => [connection.id, connection.displayName]),
  )
  const staleSources = analysis.dataQuality.issues
    .filter((issue) => issue.section === 'freshness')
    .map((issue) =>
      issue.connectionId
        ? (connectionNames.get(issue.connectionId) ?? issue.connectionId)
        : issue.id,
    )
  const conflicts = analysis.dataQuality.issues
    .filter((issue) => issue.section === 'cross_source_conflicts')
    .reduce((total, issue) => total + Math.max(1, issue.occurrences), 0)

  return {
    workspaceId: analysis.workspace.id,
    currency: analysis.workspace.baseCurrency,
    attention: ranked,
    revenueSnapshot: {
      verifiedPaid: moneyFact(analysis, 'verified_paid_revenue'),
      expected: moneyFact(analysis, 'expected_revenue'),
      committed: moneyFact(analysis, 'committed_revenue'),
      refunded: moneyFact(analysis, 'refunded_revenue'),
      netVerified: moneyFact(analysis, 'net_verified_revenue'),
      attributedVerified: moneyFact(analysis, 'attributed_verified_revenue'),
      unattributed: unattributedFact(analysis),
    },
    revenueTruth: {
      score: analysis.revenueTruth.factors.length === 0 ? null : analysis.revenueTruth.score,
      factors: analysis.revenueTruth.factors.map((factor) => ({
        key: factor.key,
        status: factor.status === 'OK' ? 'ok' : factor.status === 'WARNING' ? 'warning' : 'unknown',
        label: factor.label,
        explanation: factor.explanation ?? null,
        impact: factor.impact ?? null,
      })),
    },
    dataHealth: {
      freshness: freshness(paidFreshness ?? expectedFreshness),
      coverage: coverageMetric.availability === 'unavailable' ? null : coverageMetric.value,
      criticalIssues,
      staleSources,
      conflicts,
    },
    firstBrief: {
      state: lifecycle.state,
      ui: firstBriefUi(analysis, lifecycle),
      eligibleAt: lifecycle.eligibleAt,
      generatedAt: lifecycle.generatedAt,
      firstViewedAt: lifecycle.firstViewedAt,
      headline:
        lifecycle.state === 'READY' || lifecycle.state === 'VIEWED'
          ? (headlineInsight?.title ?? null)
          : null,
      nextAction:
        lifecycle.state === 'READY' || lifecycle.state === 'VIEWED'
          ? (headlineInsight?.action ?? null)
          : null,
    },
    freeAiAllowance: input.freeAllowance,
    checkout: input.checkout,
  }
}

async function workspaceAccess(
  c: Context<Env>,
  deps: RevenueControlRouteDeps,
): Promise<{ userId: string; repo: WorkspaceRepository }> {
  const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
  c.set('userId', userId)
  const workspaceId = c.req.param('workspaceId')
  const membership = (await deps.store.listMemberships(userId)).find(
    (candidate) => candidate.workspaceId === workspaceId,
  )
  if (!workspaceId || !membership || membership.status !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  if (!workspaceRoleHasPermission(membership.role, 'workspace.read'))
    throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
  const repo = await deps.store.forWorkspace(workspaceId)
  const workspace = await repo.getWorkspace()
  if ((workspace.status ?? 'active') !== 'active')
    throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  return { userId, repo }
}

async function currentAnalysis(repo: WorkspaceRepository, at: Date): Promise<WorkspaceAnalysis> {
  const periods = defaultPeriods(at)
  return analyzeWorkspace(repo, { period: periods.period, comparison: periods.comparison, now: at })
}

async function allowance(
  workspaceId: string,
  at: Date,
  deps: RevenueControlRouteDeps,
): Promise<RevenueControlProjectionDto['freeAiAllowance']> {
  if (!deps.aiRequests) return null
  const subscription = deps.billing?.getSubscriptionAccess
    ? await deps.billing.getSubscriptionAccess(workspaceId)
    : undefined
  const access = resolveEffectiveAccess({ ...(subscription ? { subscription } : {}), now: at })
  const usage = await deps.aiRequests.getUsage(workspaceId, at)
  if (deps.freeAccess) {
    await deps.freeAccess.project({
      workspaceId,
      paid: access.source === 'PAID_SUBSCRIPTION',
      limit: usage.limit,
      used: usage.used,
      at,
    })
  }
  if (access.source !== 'FREE_ACCESS') return null
  return freeAiAllowance(usage.limit, usage.used)
}

export function registerRevenueControlRoutes(app: Hono<Env>, deps: RevenueControlRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  app.get('/workspaces/:workspaceId/revenue-control', async (c) => {
    const { repo } = await workspaceAccess(c, deps)
    const at = now()
    const [analysis, lifecycle, freeAllowance] = await Promise.all([
      currentAnalysis(repo, at),
      ensureFirstRevenueBriefLifecycle({
        repo,
        at,
        ...(deps.freeAccess ? { freeAccess: deps.freeAccess } : {}),
      }),
      allowance(repo.workspaceId, at, deps),
    ])
    return c.json<RevenueControlProjectionDto>(
      projectRevenueControl({
        analysis,
        lifecycle,
        freeAllowance,
        checkout: resolveRevenueControlCheckout(deps.checkout, analysis.workspace),
      }),
    )
  })

  app.post('/workspaces/:workspaceId/revenue-control/brief-viewed', async (c) => {
    const { userId, repo } = await workspaceAccess(c, deps)
    const lifecycle = await markFirstRevenueBriefViewed({
      repo,
      actorId: userId,
      at: now(),
      ...(deps.freeAccess ? { freeAccess: deps.freeAccess } : {}),
    })
    return c.json({ firstBrief: lifecycle })
  })

  app.get('/workspaces/:workspaceId/revenue-control/activation', async (c) => {
    const { repo } = await workspaceAccess(c, deps)
    return c.json<RevenueControlActivationDto>(activationFromAudit(await repo.listAudit()))
  })

  app.post('/workspaces/:workspaceId/insights/feedback', async (c) => {
    const { userId, repo } = await workspaceAccess(c, deps)
    const body = await jsonObject(c)
    const insightId = stringField(body, 'insightId', { max: 80 })?.trim()
    const feedback = stringField(body, 'feedback', { max: 20 })?.trim()
    if (!insightId || (feedback !== 'USEFUL' && feedback !== 'NOT_USEFUL'))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')

    const at = now()
    const analysis = await currentAnalysis(repo, at)
    const insight = analysis.insights.find((candidate) => candidate.id === insightId)
    if (!insight) throw new HttpError(404, 'INSIGHT_NOT_FOUND', 'errors.insightNotFound')

    const recordedAt = at.toISOString()
    await repo.appendAudit({
      id: `insight_feedback:${randomUUID()}`,
      actorId: userId,
      action: 'insight_feedback_recorded',
      targetType: 'insight',
      targetId: insight.id,
      at: recordedAt,
      details: {
        feedback,
        fingerprint: `${insight.type}:${insight.calculationVersion}`,
        calculationVersion: insight.calculationVersion,
      },
    })

    return c.json<InsightFeedbackResponseDto>({
      accepted: true,
      insightId: insight.id,
      feedback,
      recordedAt,
    })
  })
}
