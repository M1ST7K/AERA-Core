import type { AuthService } from '@aera/auth'
import type { AskAeraLocale, AskAeraResponseDto } from '@aera/contracts/ask-aera'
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
import { answerWorkspaceQuestion } from './ask-aera'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import { requireProductAccess } from './product-access'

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
    const repo = await deps.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, workspace }
  }

  app.get('/workspaces/:workspaceId/entitlements', async (c) => {
    const { workspace } = await requireWorkspaceRead(c)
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
    const { workspace } = await requireWorkspaceRead(c)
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

  app.post('/workspaces/:workspaceId/ask-aera', async (c) => {
    const { repo, workspace } = await requireWorkspaceRead(c)
    await requireProductAccess(workspace.id, 'write', {
      billing: deps.billing,
      onboarding: deps.onboarding,
      now,
    })
    if (!deps.aiRequests)
      throw new HttpError(503, 'AI_REQUEST_METER_UNAVAILABLE', 'errors.aiRequestsUnavailable')

    const body = await jsonObject(c)
    const message = stringField(body, 'message', { max: 500 })!.trim()
    if (!message)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { message: 'REQUIRED' })
    const requestedLocale = stringField(body, 'locale', { max: 2, optional: true }) ?? 'ru'
    if (requestedLocale !== 'ru' && requestedLocale !== 'en')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { locale: 'INVALID' })
    const locale: AskAeraLocale = requestedLocale

    const result = await answerWorkspaceQuestion({
      repo,
      message,
      locale,
      at: now(),
      aiRequests: deps.aiRequests,
    })

    if (result.state === 'meter-unavailable')
      throw new HttpError(503, 'AI_REQUEST_METER_UNAVAILABLE', 'errors.aiRequestsUnavailable')
    if (result.state === 'limit')
      throw new HttpError(429, 'AI_REQUEST_LIMIT_REACHED', 'errors.aiRequestLimitReached', {
        used: String(result.usage.used),
        limit: String(result.usage.limit),
        periodEnd: result.usage.periodEnd,
      })
    if (result.state === 'frozen')
      throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')

    return c.json<AskAeraResponseDto>(result.response)
  })
}
