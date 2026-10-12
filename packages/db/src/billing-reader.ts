import type { BillingReader, SubscriptionAccessState } from '@aera/domain'
import { eq } from 'drizzle-orm'
import { subscriptions } from './billing-schema'
import type { AeraDatabase } from './store'

const isoOrNull = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString()

/** Read-only subscription projection for effective product access. */
export class DrizzleBillingReader implements BillingReader {
  constructor(private readonly db: AeraDatabase) {}

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    const [row] = await this.db
      .select({
        workspaceId: subscriptions.workspaceId,
        status: subscriptions.status,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
      })
      .from(subscriptions)
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)

    return row
      ? {
          workspaceId: row.workspaceId,
          status: row.status,
          currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
        }
      : undefined
  }
}
