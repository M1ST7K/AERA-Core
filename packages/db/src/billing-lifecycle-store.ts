import {
  assertSubscriptionTransition,
  type Subscription,
  type SubscriptionStatus,
} from '@aera/domain'
import { and, eq, gt, lte, or } from 'drizzle-orm'
import { subscriptions } from './billing-schema'
import type { AeraDatabase } from './store'

export type BillingLifecycleStoreErrorCode =
  'SUBSCRIPTION_NOT_FOUND' | 'SUBSCRIPTION_LIFECYCLE_CONFLICT'

export class BillingLifecycleStoreError extends Error {
  constructor(readonly code: BillingLifecycleStoreErrorCode) {
    super(code)
    this.name = 'BillingLifecycleStoreError'
  }
}

const MUTABLE_PAID_STATUSES: readonly SubscriptionStatus[] = ['ACTIVE', 'PAST_DUE', 'GRACE_PERIOD']

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function subscriptionDto(row: typeof subscriptions.$inferSelect): Subscription {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    planId: row.planId,
    status: row.status,
    currentPeriodStart: isoOrNull(row.currentPeriodStart),
    currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
    trialStart: isoOrNull(row.trialStart),
    trialEnd: isoOrNull(row.trialEnd),
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    canceledAt: isoOrNull(row.canceledAt),
    provider: row.provider,
    providerCustomerId: row.providerCustomerId,
    providerSubscriptionId: row.providerSubscriptionId,
    providerStateUpdatedAt: isoOrNull(row.providerStateUpdatedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function mutablePaidStatus(row: typeof subscriptions.$inferSelect) {
  return MUTABLE_PAID_STATUSES.includes(row.status)
}

function assertMutablePaidPeriod(row: typeof subscriptions.$inferSelect, at: Date): void {
  if (!mutablePaidStatus(row) || !row.currentPeriodEnd)
    throw new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT')
  const periodEnd = Date.parse(row.currentPeriodEnd)
  if (!Number.isFinite(periodEnd) || periodEnd <= at.getTime())
    throw new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT')
}

const mutablePaidStatusWhere = () =>
  or(
    eq(subscriptions.status, 'ACTIVE'),
    eq(subscriptions.status, 'PAST_DUE'),
    eq(subscriptions.status, 'GRACE_PERIOD'),
  )

/**
 * Owns local subscription lifecycle state only. It never grants paid access, changes plan/price
 * authority or calls a payment provider. `canceledAt` is reserved for a real terminal
 * cancellation, not the moment a future period-end cancellation is requested.
 */
export class DrizzleBillingLifecycleStore {
  constructor(private readonly db: AeraDatabase) {}

  async scheduleCancellation(workspaceId: string, at: Date): Promise<Subscription> {
    const current = await this.getWorkspaceSubscription(workspaceId)
    assertMutablePaidPeriod(current, at)
    if (current.cancelAtPeriodEnd) return subscriptionDto(current)

    const timestamp = at.toISOString()
    const rows = await this.db
      .update(subscriptions)
      .set({
        cancelAtPeriodEnd: true,
        canceledAt: null,
        updatedAt: timestamp,
      })
      .where(
        and(
          eq(subscriptions.id, current.id),
          eq(subscriptions.cancelAtPeriodEnd, false),
          gt(subscriptions.currentPeriodEnd, timestamp),
          mutablePaidStatusWhere(),
        ),
      )
      .returning()
    if (rows[0]) return subscriptionDto(rows[0])

    const latest = await this.getWorkspaceSubscription(workspaceId)
    assertMutablePaidPeriod(latest, at)
    if (latest.cancelAtPeriodEnd) return subscriptionDto(latest)
    throw new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT')
  }

  async resumeCancellation(workspaceId: string, at: Date): Promise<Subscription> {
    const current = await this.getWorkspaceSubscription(workspaceId)
    assertMutablePaidPeriod(current, at)
    if (!current.cancelAtPeriodEnd) return subscriptionDto(current)

    const timestamp = at.toISOString()
    const rows = await this.db
      .update(subscriptions)
      .set({
        cancelAtPeriodEnd: false,
        canceledAt: null,
        updatedAt: timestamp,
      })
      .where(
        and(
          eq(subscriptions.id, current.id),
          eq(subscriptions.cancelAtPeriodEnd, true),
          gt(subscriptions.currentPeriodEnd, timestamp),
          mutablePaidStatusWhere(),
        ),
      )
      .returning()
    if (rows[0]) return subscriptionDto(rows[0])

    const latest = await this.getWorkspaceSubscription(workspaceId)
    assertMutablePaidPeriod(latest, at)
    if (!latest.cancelAtPeriodEnd) return subscriptionDto(latest)
    throw new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT')
  }

  /**
   * The current YooKassa integration is one-payment-per-period, not auto-renewal. Once a paid
   * period has ended, normalize the durable status before another checkout/read path treats the
   * subscription as still paid. Scheduled cancellation ends as CANCELED; natural period expiry
   * ends as EXPIRED. This transition is idempotent and never creates payment authority.
   */
  /**
   * Failed-payment recovery without calling a provider. ACTIVE → PAST_DUE, then PAST_DUE →
   * GRACE_PERIOD. Recurring charges are not created here.
   */
  async markPaymentFailed(workspaceId: string, at: Date): Promise<Subscription> {
    const current = await this.getWorkspaceSubscription(workspaceId)
    const target: SubscriptionStatus =
      current.status === 'ACTIVE'
        ? 'PAST_DUE'
        : current.status === 'PAST_DUE'
          ? 'GRACE_PERIOD'
          : current.status
    if (target === current.status) return subscriptionDto(current)
    assertSubscriptionTransition(current.status, target)
    const timestamp = at.toISOString()
    const rows = await this.db
      .update(subscriptions)
      .set({ status: target, updatedAt: timestamp })
      .where(and(eq(subscriptions.id, current.id), eq(subscriptions.status, current.status)))
      .returning()
    if (rows[0]) return subscriptionDto(rows[0])
    throw new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT')
  }

  async reconcilePeriodEnd(workspaceId: string, at: Date): Promise<Subscription> {
    const timestamp = at.toISOString()

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await this.getWorkspaceSubscription(workspaceId)
      if (!mutablePaidStatus(current)) return subscriptionDto(current)
      if (!current.currentPeriodEnd) return subscriptionDto(current)

      const periodEndMs = Date.parse(current.currentPeriodEnd)
      if (!Number.isFinite(periodEndMs))
        throw new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT')
      if (periodEndMs > at.getTime()) return subscriptionDto(current)

      const target: SubscriptionStatus = current.cancelAtPeriodEnd ? 'CANCELED' : 'EXPIRED'
      assertSubscriptionTransition(current.status, target)
      const canceledAt = target === 'CANCELED' ? new Date(periodEndMs).toISOString() : null
      const rows = await this.db
        .update(subscriptions)
        .set({
          status: target,
          canceledAt,
          updatedAt: timestamp,
        })
        .where(
          and(
            eq(subscriptions.id, current.id),
            eq(subscriptions.cancelAtPeriodEnd, current.cancelAtPeriodEnd),
            lte(subscriptions.currentPeriodEnd, timestamp),
            mutablePaidStatusWhere(),
          ),
        )
        .returning()
      if (rows[0]) return subscriptionDto(rows[0])
      // A cancel/resume request may have won between the read and CAS update. Re-read once and
      // derive the terminal state from the winning durable flag instead of guessing.
    }

    const latest = await this.getWorkspaceSubscription(workspaceId)
    if (!mutablePaidStatus(latest)) return subscriptionDto(latest)
    if (latest.currentPeriodEnd && Date.parse(latest.currentPeriodEnd) > at.getTime())
      return subscriptionDto(latest)
    throw new BillingLifecycleStoreError('SUBSCRIPTION_LIFECYCLE_CONFLICT')
  }

  private async getWorkspaceSubscription(workspaceId: string) {
    const [row] = await this.db
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)
    if (!row) throw new BillingLifecycleStoreError('SUBSCRIPTION_NOT_FOUND')
    return row
  }
}
