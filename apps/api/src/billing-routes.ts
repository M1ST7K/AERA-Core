import { BillingStoreError } from '@aera/db'
import {
  PLAN_CODES,
  type PlanCode,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import type { BillingPaymentService } from './billing-payments'
import { HttpError, jsonObject, type Env } from './http'
import { YooKassaApiError } from './yookassa'

export type BillingRouteDeps = {
  billing?: BillingPaymentService
  access: (
    c: Context<Env>,
    permission?: WorkspacePermission,
  ) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>
}

function billingError(error: unknown): never {
  if (error instanceof BillingStoreError) {
    if (
      error.code === 'PLAN_PRICE_UNAVAILABLE' ||
      error.code === 'SLOT_PRICE_UNAVAILABLE'
    )
      throw new HttpError(409, error.code, `errors.billing.${error.code}`)
    if (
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
  app.post('/workspaces/:workspaceId/billing/checkout', async (c) => {
    await deps.access(c, 'billing.manage')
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
      return c.json(result, 201)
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
