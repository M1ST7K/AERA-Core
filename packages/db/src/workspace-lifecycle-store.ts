import type { Subscription } from '@aera/domain'
import { and, eq, sql } from 'drizzle-orm'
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

export type WorkspaceDeletionCommit = 'DELETED' | 'BILLING_ACTIVE' | 'NOT_FOUND'

/**
 * Cross-domain lifecycle boundary for the two operations that must never race:
 * deleting a workspace and re-enabling recurring billing. The workspace row is the lock row.
 * Invitation acceptance uses the same team advisory lock during deletion so no membership can
 * be activated after the lifecycle decision commits.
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
