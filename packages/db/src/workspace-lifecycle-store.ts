import { and, eq, inArray, sql } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

export type WorkspaceDeletionCommit =
  | 'DELETED'
  | 'BILLING_ACTIVE'
  | 'BILLING_PENDING'
  | 'NOT_FOUND'

/**
 * Cross-domain lifecycle boundary for commercial operations that must never race with workspace
 * deletion. The workspace row is the lock row. Checkout/subscription-change claims and recurring
 * billing updates take the same row lock in their repositories, while invitation creation is also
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
      // service. Their claims also lock the workspace row, making this check race-free.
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
}
