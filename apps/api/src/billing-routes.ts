import type { AuthService } from '@aera/auth'
import {
  BillingLifecycleStoreError,
  BillingStoreError,
  type DrizzleBillingLifecycleStore,
} from '@aera/db'
import {
  addonsWithinPlan,
  isAddonQuantity,
  isBillingPeriod,
  PLAN_CODES,
  workspaceRoleHasPermission,
  type PlanCode,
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

export type BillingRouteDeps = {
  auth: AuthService
  store: TenantStore
  billing?: BillingPaymentService
  lifecycle?: BillingLifecycleStore
  /** Historical compatibility only. Production Revenue Control sets this false. */
  allowLegacyCheckout?: boolean
  now?: () => Date
}

function billingError(error: unknown): never {
  if (error instanceof BillingWebhookInputError)
    throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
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
      error.code === 'AI_PACK_PRICE_UNAVAILABLE' ||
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

  app.post('/workspaces/:workspaceId/billing/checkout', async (c) => {
    await requireBillingManager(c)
    if (deps.allowLegacyCheckout === false)
      throw new HttpError(410, 'LEGACY_CHECKOUT_DISABLED', 'errors.billing.legacyCheckoutDisabled')
    if (!deps.billing)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')

    const body = await jsonObject(c)
    const planCode = body['planCode']
    const integrationSlotQuantity = body['integrationSlotQuantity'] ?? 0
    const aiRequestPackQuantity = body['aiRequestPackQuantity'] ?? 0
    const billingPeriod = body['billingPeriod'] ?? 'MONTH'
    if (!isBillingPeriod(billingPeriod))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        billingPeriod: 'INVALID',
      })
    if (typeof planCode !== 'string' || !PLAN_CODES.includes(planCode as PlanCode))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        planCode: 'INVALID',
      })
    if (!isAddonQuantity(integrationSlotQuantity))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        integrationSlotQuantity: 'OUT_OF_RANGE',
      })
    if (!isAddonQuantity(aiRequestPackQuantity))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        aiRequestPackQuantity: 'OUT_OF_RANGE',
      })
    if (
      !addonsWithinPlan(planCode as PlanCode, {
        crm: integrationSlotQuantity,
        aiRequestPacks: aiRequestPackQuantity,
      })
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        addons: 'ABOVE_PLAN_LIMIT',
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
        aiRequestPackQuantity,
        billingPeriod,
        idempotencyKey,
      })
      return c.json(result, 201)
    } catch (error) {
      billingError(error)
    }
  })

  app.post('/workspaces/:workspaceId/billing/subscription/cancel', async (c) => {
    await requireBillingManager(c)
    if (!deps.lifecycle)
      throw new HttpError(503, 'BILLING_LIFECYCLE_UNAVAILABLE', 'errors.billing.unavailable')
    try {
      return c.json(
        await deps.lifecycle.scheduleCancellation(c.req.param('workspaceId'), now()),
        200,
      )
    } catch (error) {
      billingError(error)
    }
  })

  app.post('/workspaces/:workspaceId/billing/subscription/resume', async (c) => {
    await requireBillingManager(c)
    if (!deps.lifecycle)
      throw new HttpError(503, 'BILLING_LIFECYCLE_UNAVAILABLE', 'errors.billing.unavailable')
    try {
      return c.json(await deps.lifecycle.resumeCancellation(c.req.param('workspaceId'), now()), 200)
    } catch (error) {
      billingError(error)
    }
  })

  // Historical provider callback. This remains available for old YooKassa transactions even when
  // new YooKassa checkout creation is disabled.
  app.post('/billing/yookassa/webhook', async (c) => {
    if (!deps.billing)
      throw new HttpError(503, 'BILLING_PROVIDER_UNAVAILABLE', 'errors.billing.unavailable')
    const rawBody = await c.req.text()
    if (!rawBody || rawBody.length > 256 * 1024)
      throw new HttpError(400, 'INVALID_PAYMENT_WEBHOOK', 'errors.billing.webhook')
    try {
      await deps.billing.handleWebhook(rawBody)
      return c.body(null, 200)
    } catch (error) {
      billingError(error)
    }
  })
}
