import type { AuthService } from '@aera/auth'
import type { SignalsDto } from '@aera/contracts/signals'
import {
  workspaceRoleHasPermission,
  type BillingReader,
  type OnboardingReader,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { parsePeriods, PeriodError } from './period'
import { requireProductAccess } from './product-access'
import { buildSignalEvidenceBundle } from './signal-evidence'

export type SignalRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingReader
  onboarding?: OnboardingReader
  now?: () => Date
}

/**
 * Register the V2.1 deterministic Signal + Evidence snapshot.
 *
 * Authority order is deliberate: session -> active membership -> analytics.read -> active
 * workspace -> commercial product read -> period/analysis -> Signal/Evidence projection.
 */
export function registerSignalRoutes(app: Hono<Env>, deps: SignalRouteDeps): void {
  const now = deps.now ?? (() => new Date())

  app.get('/workspaces/:workspaceId/signals', async (c: Context<Env>) => {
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
    return c.json<SignalsDto>(buildSignalEvidenceBundle(workspaceId, analysis, at.toISOString()))
  })
}
