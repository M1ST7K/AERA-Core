import type { AuthService } from '@aera/auth'
import type {
  BillingCenterDto,
  BillingCheckoutResponseDto,
  BillingSubscriptionLifecycleDto,
} from '@aera/contracts/billing'
import {
  BillingCenterReaderError,
  BillingLifecycleStoreError,
  BillingStoreError,
  type DrizzleBillingCenterReader,
  type DrizzleBillingLifecycleStore,
} from '@aera/db'
import {
  PLAN_CODES,
  resolveEffectiveAccess,
  workspaceRoleHasPermission,
  type OnboardingReader,
  type PlanCode,
  type SubscriptionStatus,
} from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { BillingWebhookInputError, type BillingPaymentService } from './billing-payments'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { YooKassaApiError } from './yookassa'

export type BillingLifecycleStore = Pick<
  DrizzleBillingLifecycleStore,
  'scheduleCancellation' | 'resumeCancellation'
>

export type BillingCenterReader = Pick<DrizzleBillingCenterReader, 'getWorkspaceBillingCenter'>

export type BillingRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingPaymentService
  lifecycle?: BillingLifecycleStore
  center?: BillingCenterReader
  onboarding?: Pick<OnboardingReader, 'getTrialGrantForWorkspace'>
  now?: () => Date
}

const MUTABLE_PAID_STATUSES = new Set<SubscriptionStatus>(['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD'])

function parsedFuture(value: string | null, at: Date): boolean {
  if (!value) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > at.getTime()
}

function paidPeriodEnded(status: SubscriptionStatus, value: string | null, at: Date): boolean {
  if (!MUTABLE_PAID_STATUSES.has(status) || !value) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed <= at.getTime()
}

function billingActions(
  center: Awaited<ReturnType<BillingCenterReader['getWorkspaceBillingCenter']>>,
  at: Date,
): BillingCenterDto['actions'] {
  const subscription = center.subscription
  const mutablePaid = subscription ? MUTABLE_PAID_STATUSES.has(subscription.status) : false
  const livePaidPeriod =
    subscription !== null && mutablePaid && parsedFuture(subscription.currentPeriodEnd, at)
  const canRecoverExpiredPaid =
    subscription !== null && paidPeriodEnded(subscription.status, subscription.currentPeriodEnd, at)
  const checkoutStateAllows = subscription === null || !mutablePaid || canRecoverExpiredPaid

  return {
    canCheckout: center.catalog.plans.length > 0 && !center.openCheckout && checkoutStateAllows,
    canCancel: Boolean(livePaidPeriod && subscription && !subscription.cancelAtPeriodEnd),
    canResume: Boolean(livePaidPeriod && subscription?.cancelAtPeriodEnd),
  }
}

function lifecycleDto(
  subscription: Awaited<ReturnType<BillingLifecycleStore['scheduleCancellation']>>,
): BillingSubscriptionLifecycleDto {
  return {
    workspaceId: subscription.workspaceId,
    status: subscription.status,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    canceledAt: subscription.canceledAt,
  }
}

function billingError(error: unknown): never {
  if (error instanceof BillingWebhookInputError)
    throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
  if (error instanceof BillingCenterReaderError)
    throw new HttpError(503, 'BILLING_CENTER_UNAVAILABLE', 'errors.billing.unavailable')
  if (error instanceof BillingLifecycleStoreError) {
    if (error.code === 'SUBSCRIPTION_NOT_FOUND')
      throw new HttpError(404, error.code, `errors.billing.${error.code}`)
    if (error.code === 'SUBSCRIPTION_LIFECYCLE_CONFLICT')
      throw new HttpError(409, error.code, `errors.billing.${error.code}`)
  }
  if (error instanceof BillingStoreError) {
    if (
      error.code === 'PLAN_PRICE_UNAVAILABLE' ||
      error.code === 'SLOT_PRICE_UNAVAILABLE' ||
      error.code === 'CHECKOUT_IDEMPOTENCY_CONFLICT' ||
      error.code === 'CHECKOUT_ALREADY_OPEN' ||
      error.code === 'SUBSCRIPTION_ALREADY_PAID'
    )
      throw new HttpError(409, error.code, `errors.billing.${error.code}`)
  }
  if (error instanceof YooKassaApiError)
    throw new HttpError(502, 'PAYMENT_PROVIDER_ERROR', 'errors.billing.provider')
  throw error
}

export function registerBillingRoutes(app: Hono<Env>, deps: BillingRouteDeps): void {
  const now = deps.now ?? (() => new Date())
  const requireBillingManager = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (candidate) => candidate.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'billing.manage'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
  }

  app.get('/workspaces/:workspaceId/billing', async (c) => {
    await requireBillingManager(c)
    if (!deps.center || !deps.onboarding)
      throw new HttpError(503, 'BILLING_CENTER_UNAVAILABLE', 'errors.billing.unavailable')

    const workspaceId = c.req.param('workspaceId')
    const at = now()
    try {
      const center = await deps.center.getWorkspaceBillingCenter(workspaceId, at)
      const trialGrant = await deps.onboarding.getTrialGrantForWorkspace(workspaceId)
      const effectiveAccess = resolveEffectiveAccess({
        ...(center.subscription
          ? {
              subscription: {
                workspaceId,
                status: center.subscription.status,
                currentPeriodEnd: center.subscription.currentPeriodEnd,
              },
            }
          : {}),
        ...(trialGrant ? { trialGrant } : {}),
        now: at,
      })

      return c.json<BillingCenterDto>({
        workspaceId,
        effectiveAccess,
        subscription: center.subscription,
        catalog: center.catalog,
        openCheckout: center.openCheckout,
        latestPayment: center.latestPayment,
        actions: billingActions(center, at),
      })
    } catch (error) {
      billingError(error)
    }
  })

  app.post('/workspaces/:workspaceId/billing/checkout', async (c) => {
    await requireBillingManager(c)
    if (!deps.billing)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')

    const body = await jsonObject(c)
    const planCode = body['planCode']
    const integrationSlotQuantity = body['integrationSlotQuantity'] ?? 0
    if (typeof planCode !== 'string' || !PLAN_CODES.includes(planCode as PlanCode))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        planCode: 'INVALID',
      })
    if (
      typeof integrationSlotQuantity !== 'number' ||
      !Number.isInteger(integrationSlotQuantity) ||
      integrationSlotQuantity < 0 ||
      integrationSlotQuantity > 10
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        integrationSlotQuantity: 'OUT_OF_RANGE',
      })
    const idempotencyKey = c.req.header('x-aera-idempotency-key')?.trim()
    if (!idempotencyKey || idempotencyKey.length > 128)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        idempotencyKey: 'REQUIRED',
      })

    try {
      const result = await deps.billing.createCheckout({
        workspaceId: c.req.param('workspaceId'),
        planCode: planCode as PlanCode,
        integrationSlotQuantity,
        idempotencyKey,
      })
      return c.json<BillingCheckoutResponseDto>(
        {
          checkoutId: result.checkoutId,
          confirmationUrl: result.confirmationUrl,
          amountMinor: result.amountMinor,
          currency: result.currency,
        },
        201,
      )
    } catch (error) {
      billingError(error)
    }
  })

  app.post('/workspaces/:workspaceId/billing/subscription/cancel', async (c) => {
    await requireBillingManager(c)
    if (!deps.lifecycle)
      throw new HttpError(503, 'BILLING_LIFECYCLE_UNAVAILABLE', 'errors.billing.unavailable')
    try {
      const subscription = await deps.lifecycle.scheduleCancellation(c.req.param('workspaceId'), now())
      return c.json<BillingSubscriptionLifecycleDto>(lifecycleDto(subscription), 200)
    } catch (error) {
      billingError(error)
    }
  })

  app.post('/workspaces/:workspaceId/billing/subscription/resume', async (c) => {
    await requireBillingManager(c)
    if (!deps.lifecycle)
      throw new HttpError(503, 'BILLING_LIFECYCLE_UNAVAILABLE', 'errors.billing.unavailable')
    try {
      const subscription = await deps.lifecycle.resumeCancellation(c.req.param('workspaceId'), now())
      return c.json<BillingSubscriptionLifecycleDto>(lifecycleDto(subscription), 200)
    } catch (error) {
      billingError(error)
    }
  })

  // Public provider callback. It deliberately does not trust a browser session or return URL.
  // Commercial mutation occurs only after durable journaling and an authenticated provider GET.
  app.post('/billing/yookassa/webhook', async (c) => {
    if (!deps.billing)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
    const rawBody = await c.req.text()
    if (!rawBody || rawBody.length > 256 * 1024)
      throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
    try {
      await deps.billing.handleWebhook(rawBody)
      // YooKassa treats HTTP 200 as acknowledgement; body content is irrelevant.
      return c.body(null, 200)
    } catch (error) {
      billingError(error)
    }
  })
}
