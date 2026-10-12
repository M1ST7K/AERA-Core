import type { AuthService } from '@aera/auth'
import type { WorkspaceEntitlementsDto } from '@aera/contracts/entitlements'
import {
  resolveEffectiveAccess,
  workspaceRoleHasPermission,
  type BillingReader,
  type OnboardingReader,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'

export type EffectiveEntitlementRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingReader
  onboarding?: OnboardingReader
  now?: () => Date
}

/**
 * Register the dedicated server-owned commercial/trial access projection.
 *
 * Workspace/session authority is resolved before billing or TrialGrant state is read so foreign,
 * inactive and suspended tenants fail closed without leaking commercial state.
 */
export function registerEffectiveEntitlementRoutes(
  app: Hono<Env>,
  deps: EffectiveEntitlementRouteDeps,
): void {
  const now = deps.now ?? (() => new Date())

  const requireWorkspaceRead = async (c: Context<Env>): Promise<string> => {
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
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return workspaceId
  }

  app.get('/workspaces/:workspaceId/entitlements', async (c) => {
    const workspaceId = await requireWorkspaceRead(c)
    if (!deps.billing || !deps.onboarding)
      throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')

    const [subscription, trialGrant] = await Promise.all([
      deps.billing.getSubscriptionAccess(workspaceId),
      deps.onboarding.getTrialGrantForWorkspace(workspaceId),
    ])

    return c.json<WorkspaceEntitlementsDto>({
      workspaceId,
      effectiveAccess: resolveEffectiveAccess({
        ...(subscription ? { subscription } : {}),
        ...(trialGrant ? { trialGrant } : {}),
        now: now(),
      }),
    })
  })
}
