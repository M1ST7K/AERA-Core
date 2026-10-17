import type { AuthService } from '@aera/auth'
import type { WorkspaceEntitlementsDto } from '@aera/contracts/entitlements'
import type { WorkspaceSubscriptionDto } from '@aera/contracts/subscription'
import {
  isWorkspaceFrozen,
  resolveEffectiveAccess,
  workspaceRoleHasPermission,
  type AiRequestMeter,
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
  aiRequests?: AiRequestMeter
  /** Whether checkout has a payment provider behind it. */
  paymentsEnabled?: boolean
  now?: () => Date
}

type SubscriptionOverviewReader = BillingReader & {
  getSubscriptionOverview?: (
    workspaceId: string,
  ) => Promise<WorkspaceSubscriptionDto['subscription']>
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

  const requireWorkspaceRead = async (c: Context<Env>) => {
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
    return workspace
  }

  app.get('/workspaces/:workspaceId/entitlements', async (c) => {
    const workspace = await requireWorkspaceRead(c)
    const workspaceId = workspace.id
    if (!deps.billing || !deps.onboarding)
      throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')

    const [subscription, trialGrant] = await Promise.all([
      deps.billing.getSubscriptionAccess(workspaceId),
      deps.onboarding.getTrialGrantForWorkspace(workspaceId),
    ])

    const effectiveAccess = resolveEffectiveAccess({
      ...(subscription ? { subscription } : {}),
      ...(trialGrant ? { trialGrant } : {}),
      now: now(),
    })
    const onboarding = await deps.onboarding.getWorkspaceOnboarding(workspaceId)
    return c.json<WorkspaceEntitlementsDto>({
      workspaceId,
      effectiveAccess,
      frozen: isWorkspaceFrozen({
        access: effectiveAccess,
        onboardingStage: onboarding?.stage ?? null,
        trialGranted: trialGrant !== undefined,
      }),
    })
  })

  app.get('/workspaces/:workspaceId/billing/subscription', async (c) => {
    const workspace = await requireWorkspaceRead(c)
    const billing = deps.billing as SubscriptionOverviewReader | undefined
    if (!billing?.getSubscriptionOverview)
      throw new HttpError(503, 'BILLING_SUBSCRIPTION_UNAVAILABLE', 'errors.billing.unavailable')

    return c.json<WorkspaceSubscriptionDto>({
      workspaceId: workspace.id,
      subscription: await billing.getSubscriptionOverview(workspace.id),
      limits: workspace.entitlements,
      aiRequests: deps.aiRequests ? await deps.aiRequests.getUsage(workspace.id, now()) : null,
      paymentsEnabled: deps.paymentsEnabled === true,
    })
  })
}
