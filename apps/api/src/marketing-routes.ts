import type { AuthService } from '@aera/auth'
import type { MarketingDto } from '@aera/contracts/marketing'
import {
  workspaceRoleHasPermission,
  type BillingReader,
  type OnboardingReader,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { buildMarketingCampaignEvidence } from '@aera/metrics'
import { analyzeWorkspace } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { parsePeriods, PeriodError } from './period'
import { metricsDto } from './present'
import { requireProductAccess } from './product-access'

const MARKETING_METRICS = ['ad_spend', 'cost_per_lead', 'cac', 'romi'] as const

export type MarketingRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingReader
  onboarding?: OnboardingReader
  now?: () => Date
}

/**
 * Register the provider-neutral marketing evidence projection.
 *
 * Authority order is deliberate: session -> active membership -> analytics.read -> active
 * workspace -> commercial product read -> period/analysis/evidence projection.
 */
export function registerMarketingRoutes(app: Hono<Env>, deps: MarketingRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  app.get('/workspaces/:workspaceId/marketing', async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'analytics.read'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')

    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')

    await requireProductAccess(workspaceId, 'read', {
      ...(deps.billing ? { billing: deps.billing } : {}),
      ...(deps.onboarding ? { onboarding: deps.onboarding } : {}),
      now,
    })

    const at = now()
    let periods: ReturnType<typeof parsePeriods>
    try {
      periods = parsePeriods(c.req.query(), at, workspace.entitlements.historyDays)
    } catch (error) {
      if (error instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw error
    }

    const analysis = await analyzeWorkspace(repo, { ...periods, now: at })

    return c.json<MarketingDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      currency: workspace.baseCurrency,
      generatedAt: at.toISOString(),
      metrics: metricsDto(analysis, MARKETING_METRICS),
      campaigns: buildMarketingCampaignEvidence({
        records: analysis.records,
        payments: analysis.current.resolution.payments,
        period: analysis.current.period,
        baseCurrency: workspace.baseCurrency,
      }),
    })
  })
}
