import type { AuthService } from '@aera/auth'
import type { AskAeraLocale, AskAeraResponseDto } from '@aera/contracts/ask-aera'
import type { WorkspaceEntitlementsDto } from '@aera/contracts/entitlements'
import type { WorkspaceSubscriptionDto } from '@aera/contracts/subscription'
import {
  resolveEffectiveAccess,
  resolveProductAccess,
  workspaceRoleHasPermission,
  type AiRequestMeter,
  type BillingReader,
  type ForecastSnapshotStore,
  type FreeAccessLifecycle,
  type InsightStateStore,
  type OnboardingReader,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { answerWorkspaceQuestion } from './ask-aera'
import {
  cloudRuFoundationModelsConfigFromEnv,
  improveWithCloudRu,
  type CloudRuFoundationModelsConfig,
} from './gigachat'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import { requireProductAccess } from './product-access'
import {
  registerRevenueControlRoutes,
  resolveRevenueControlCheckout,
  type RevenueControlCheckoutSource,
} from './revenue-control'

export type EffectiveEntitlementRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingReader
  /** Historical compatibility only; TrialGrant no longer participates in access decisions. */
  onboarding?: OnboardingReader
  aiRequests?: AiRequestMeter
  freeAccess?: FreeAccessLifecycle
  insightStates?: InsightStateStore
  forecastSnapshots?: ForecastSnapshotStore
  cloudRu?: CloudRuFoundationModelsConfig
  /** Authoritative Revenue Control checkout projection or server-owned per-workspace resolver. */
  checkout?: RevenueControlCheckoutSource
  /** Legacy UI signal only. It must never be used as Revenue Control checkout authority. */
  paymentsEnabled?: boolean
  now?: () => Date
}

type SubscriptionOverviewReader = BillingReader & {
  getSubscriptionOverview?: (
    workspaceId: string,
  ) => Promise<WorkspaceSubscriptionDto['subscription']>
}

/** Register the server-owned paid + no-card free access projection. */
export function registerEffectiveEntitlementRoutes(
  app: Hono<Env>,
  deps: EffectiveEntitlementRouteDeps,
): void {
  const now = deps.now ?? (() => new Date())
  const cloudRu = deps.cloudRu ?? cloudRuFoundationModelsConfigFromEnv(process.env)

  registerRevenueControlRoutes(app, {
    auth: deps.auth,
    store: deps.store,
    ...(deps.billing ? { billing: deps.billing } : {}),
    ...(deps.aiRequests ? { aiRequests: deps.aiRequests } : {}),
    ...(deps.freeAccess ? { freeAccess: deps.freeAccess } : {}),
    ...(deps.insightStates ? { insightStates: deps.insightStates } : {}),
    ...(deps.forecastSnapshots ? { forecastSnapshots: deps.forecastSnapshots } : {}),
    checkout: deps.checkout ?? null,
    now,
  })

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
    if (!deps.billing)
      throw new HttpError(503, 'ENTITLEMENTS_UNAVAILABLE', 'errors.entitlementsUnavailable')
    const subscription = await deps.billing.getSubscriptionAccess(workspaceId)
    const at = now()
    const effectiveAccess = resolveEffectiveAccess({
      ...(subscription ? { subscription } : {}),
      now: at,
    })
    const onboarding = deps.onboarding
      ? await deps.onboarding.getWorkspaceOnboarding(workspaceId)
      : undefined
    const usage = deps.aiRequests ? await deps.aiRequests.getUsage(workspaceId, at) : null
    const persisted = deps.freeAccess
      ? await deps.freeAccess.project({
          workspaceId,
          paid: effectiveAccess.source === 'PAID_SUBSCRIPTION',
          limit: usage?.limit ?? 15,
          used: usage?.used ?? 0,
          at,
        })
      : null
    return c.json<WorkspaceEntitlementsDto>({
      workspaceId,
      effectiveAccess,
      frozen: false,
      productAccess: resolveProductAccess({
        ...(workspace.status ? { workspaceStatus: workspace.status } : {}),
        onboardingStage: onboarding?.stage ?? null,
        access: effectiveAccess,
        ...(persisted ? { freeAccessStatus: persisted.status } : {}),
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
      checkout: resolveRevenueControlCheckout(deps.checkout, workspace),
      paymentsEnabled: deps.paymentsEnabled === true,
    })
  })

  app.post('/workspaces/:workspaceId/ask-aera', async (c) => {
    const { repo, workspace } = await requireWorkspaceRead(c)
    await requireProductAccess(workspace.id, 'write', {
      ...(deps.billing ? { billing: deps.billing } : {}),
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
        remaining: String(result.usage.remaining),
        periodEnd: result.usage.periodEnd,
      })
    if (result.state === 'frozen')
      throw new HttpError(403, 'PRODUCT_ACCESS_BLOCKED', 'errors.productAccessBlocked')

    if (!cloudRu || !result.response.recognized || result.response.kind === 'sources')
      return c.json<AskAeraResponseDto>(result.response)

    try {
      const tier = result.response.kind === 'changes' ? 'quality' : 'fast'
      const answer = await improveWithCloudRu({
        question: message,
        factualAnswer: result.response.answer,
        locale,
        tier,
        config: cloudRu,
      })
      return c.json<AskAeraResponseDto>({ ...result.response, answer })
    } catch (error) {
      console.error(
        '[ask-aera] Cloud.ru presentation failed; using semantic fallback:',
        error instanceof Error ? error.message : error,
      )
      return c.json<AskAeraResponseDto>(result.response)
    }
  })
}
