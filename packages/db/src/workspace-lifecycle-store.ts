import type { Subscription } from '@aera/domain'
import { and, eq, inArray, sql } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function subscription(row: typeof s.subscriptions.$inferSelect): Subscription {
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
    providerCustomerId: row.providerCustomerId,
    providerSubscriptionId: row.providerSubscriptionId,
    providerStateUpdatedAt: isoOrNull(row.providerStateUpdatedAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

export type WorkspaceDeletionCommit =
  | 'DELETED'
  | 'BILLING_ACTIVE'
  | 'BILLING_PENDING'
  | 'NOT_FOUND'

/**
 * Cross-domain lifecycle boundary for commercial operations that must never race with workspace
 * deletion. The workspace row is the lock row. Checkout/subscription-change claims and recurring
 * billing resume take the same row lock in their repositories, while invitation acceptance is
 * fenced by the team advisory lock.
 */
export class DrizzleWorkspaceLifecycleStore {
  constructor(private readonly db: AeraDatabase) {}

  async deleteIfBillingSafe(workspaceId: string): Promise<WorkspaceDeletionCommit> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`team:${workspaceId}`}))`)
      const [workspace] = await tx
        .select({ status: s.workspaces.status })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, workspaceId))
        .for('update')
        .limit(1)
      if (!workspace) return 'NOT_FOUND'
      if (workspace.status === 'deleted') return 'DELETED'

      // These rows represent commercial operations that may still activate or reconfigure paid
      // service. Because their creation also locks the workspace row, this check is race-free.
      const [pendingCheckout] = await tx
        .select({ id: s.checkoutAttempts.id })
        .from(s.checkoutAttempts)
        .where(
          and(
            eq(s.checkoutAttempts.workspaceId, workspaceId),
            inArray(s.checkoutAttempts.status, ['CREATED', 'PROVIDER_PENDING']),
          ),
        )
        .limit(1)
      if (pendingCheckout) return 'BILLING_PENDING'

      const [pendingChange] = await tx
        .select({ id: s.subscriptionChangeRequests.id })
        .from(s.subscriptionChangeRequests)
        .where(
          and(
            eq(s.subscriptionChangeRequests.workspaceId, workspaceId),
            inArray(s.subscriptionChangeRequests.status, ['REQUESTED', 'PROVIDER_ACCEPTED']),
          ),
        )
        .limit(1)
      if (pendingChange) return 'BILLING_PENDING'

      const [current] = await tx
        .select({
          planId: s.subscriptions.planId,
          status: s.subscriptions.status,
          cancelAtPeriodEnd: s.subscriptions.cancelAtPeriodEnd,
        })
        .from(s.subscriptions)
        .where(eq(s.subscriptions.workspaceId, workspaceId))
        .limit(1)

      const recurring =
        current?.planId !== null &&
        current?.planId !== undefined &&
        (current.status === 'ACTIVE' ||
          current.status === 'PAST_DUE' ||
          current.status === 'GRACE_PERIOD')
      if (recurring && !current.cancelAtPeriodEnd) return 'BILLING_ACTIVE'

      const [deleted] = await tx
        .update(s.workspaces)
        .set({ status: 'deleted' })
        .where(and(eq(s.workspaces.id, workspaceId), eq(s.workspaces.status, workspace.status)))
        .returning({ id: s.workspaces.id })
      return deleted ? 'DELETED' : 'NOT_FOUND'
    })
  }

  /**
   * Commits the local half of a provider resume only while the workspace is still active.
   * Locking the workspace row serializes this with deleteIfBillingSafe across API processes.
   */
  async commitSubscriptionResumeIfActive(input: {
    workspaceId: string
    subscriptionId: string
    at: string
  }): Promise<Subscription | null> {
    return this.db.transaction(async (tx) => {
      const [workspace] = await tx
        .select({ status: s.workspaces.status })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, input.workspaceId))
        .for('update')
        .limit(1)
      if (!workspace || workspace.status !== 'active') return null

      const [row] = await tx
        .update(s.subscriptions)
        .set({ cancelAtPeriodEnd: false, canceledAt: null, updatedAt: input.at })
        .where(
          and(
            eq(s.subscriptions.id, input.subscriptionId),
            eq(s.subscriptions.workspaceId, input.workspaceId),
            eq(s.subscriptions.status, 'ACTIVE'),
          ),
        )
        .returning()
      return row ? subscription(row) : null
    })
  }
}
