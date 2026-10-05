import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { BillingFoundationService } from '@aera/billing'
import type { TenantStore } from '@aera/ingestion'
import type { Hono } from 'hono'
import { bearer, HttpError, jsonObject, stringField, type Env } from './http'
import { RateLimiter } from './rate-limit'

type WorkspaceDeletionResult = {
  workspaceId: string
  status: 'deleted'
}

/**
 * Blueprint §68: destructive workspace lifecycle is deliberately isolated from normal settings.
 * Reauthentication proves recent possession of the account credential; exact-name confirmation
 * prevents accidental clicks; soft-delete keeps retained data available to the deletion workflow.
 */
export function registerWorkspaceLifecycleRoutes(
  app: Hono<Env>,
  options: {
    auth: AuthService
    store: TenantStore
    billing: BillingFoundationService
    now?: () => Date
  },
): void {
  const now = options.now ?? (() => new Date())
  const reauthenticationLimiter = new RateLimiter(now, 5, 15 * 60_000)

  app.post('/workspaces/:workspaceId/delete', async (c) => {
    const resolved = await options.auth.resolveAccess(bearer(c.req.header('authorization')))
    if (!resolved.emailVerified) throw new HttpError(403, 'EMAIL_NOT_VERIFIED', 'errors.forbidden')

    const workspaceId = c.req.param('workspaceId')
    const membership = (await options.store.listMemberships(resolved.userId)).find(
      (candidate) => candidate.workspaceId === workspaceId && candidate.status === 'active',
    )
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (membership.role !== 'owner')
      throw new HttpError(403, 'OWNER_REQUIRED', 'errors.forbidden')

    const repo = await options.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (workspace.isDemo)
      throw new HttpError(409, 'DEMO_WORKSPACE_IMMUTABLE', 'errors.billingConflict')

    const body = await jsonObject(c)
    const confirmation = stringField(body, 'confirmation', { max: 120 })!
    const currentPassword = stringField(body, 'currentPassword', { max: 256 })!
    if (confirmation !== workspace.name)
      throw new HttpError(400, 'WORKSPACE_CONFIRMATION_MISMATCH', 'errors.validation', {
        confirmation: 'MISMATCH',
      })

    if (!reauthenticationLimiter.allow(resolved.userId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const user = await options.auth.store.getUser(resolved.userId)
    if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'errors.auth.UNAUTHENTICATED')
    const authenticated = await options.auth.identity.authenticate({
      email: user.email,
      password: currentPassword,
    })
    if (!authenticated || authenticated.id !== resolved.userId)
      throw new HttpError(401, 'REAUTHENTICATION_FAILED', 'errors.auth.INVALID_CREDENTIALS')

    // Do not create an orphaned recurring charge. The owner must first explicitly schedule
    // cancellation through Billing; terminal/trial states and already-cancel-at-period-end are safe.
    const subscription = (await options.billing.workspaceState(workspaceId)).subscription
    const recurringPaidSubscription =
      subscription !== null &&
      subscription.planId !== null &&
      (subscription.status === 'ACTIVE' ||
        subscription.status === 'PAST_DUE' ||
        subscription.status === 'GRACE_PERIOD')
    if (recurringPaidSubscription && !subscription.cancelAtPeriodEnd)
      throw new HttpError(
        409,
        'WORKSPACE_SUBSCRIPTION_CANCELLATION_REQUIRED',
        'errors.billingConflict',
      )

    const at = now().toISOString()
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: resolved.userId,
      action: 'WORKSPACE_DELETION_REQUESTED',
      targetType: 'workspace',
      targetId: workspaceId,
      at,
      details: {
        requestId: c.get('requestId'),
        subscriptionStatus: subscription?.status ?? 'NONE',
        cancellationScheduled: subscription?.cancelAtPeriodEnd ?? false,
      },
    })

    const deleted = await options.store.setWorkspaceStatus(workspaceId, 'deleted')
    if (!deleted || deleted.status !== 'deleted')
      throw new HttpError(409, 'WORKSPACE_DELETE_CONFLICT', 'errors.billingConflict')

    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: resolved.userId,
      action: 'WORKSPACE_DELETED',
      targetType: 'workspace',
      targetId: workspaceId,
      at: now().toISOString(),
      details: { requestId: c.get('requestId') },
    })

    return c.json<WorkspaceDeletionResult>({ workspaceId, status: 'deleted' })
  })
}
