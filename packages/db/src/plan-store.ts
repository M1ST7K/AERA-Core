import { and, eq } from 'drizzle-orm'
import type { AeraDatabase } from './index'
import { salesPlans } from './plan-schema'

export const SALES_PLAN_METRICS = ['won_amount', 'won_count', 'new_deals', 'tasks_done'] as const
export type SalesPlanMetric = (typeof SALES_PLAN_METRICS)[number]
/** owner key of a target set for the whole team. */
export const TEAM_PLAN_OWNER = '*'

export type SalesPlan = {
  period: string
  ownerKey: string
  metric: SalesPlanMetric
  target: number
  updatedAt: string
  updatedBy: string | null
}

export interface SalesPlanStore {
  list(workspaceId: string, period: string): Promise<SalesPlan[]>
  put(workspaceId: string, plan: SalesPlan): Promise<void>
  remove(
    workspaceId: string,
    period: string,
    ownerKey: string,
    metric: SalesPlanMetric,
  ): Promise<void>
}

const key = (workspaceId: string, period: string, ownerKey: string, metric: string) =>
  `${workspaceId}\u0000${period}\u0000${ownerKey}\u0000${metric}`

export class MemorySalesPlanStore implements SalesPlanStore {
  private readonly rows = new Map<string, SalesPlan & { workspaceId: string }>()
  async list(workspaceId: string, period: string) {
    return [...this.rows.values()]
      .filter((row) => row.workspaceId === workspaceId && row.period === period)
      .map(({ workspaceId: _id, ...plan }) => ({ ...plan }))
  }
  async put(workspaceId: string, plan: SalesPlan) {
    this.rows.set(key(workspaceId, plan.period, plan.ownerKey, plan.metric), {
      ...plan,
      workspaceId,
    })
  }
  async remove(workspaceId: string, period: string, ownerKey: string, metric: SalesPlanMetric) {
    this.rows.delete(key(workspaceId, period, ownerKey, metric))
  }
}

export class DrizzleSalesPlanStore implements SalesPlanStore {
  constructor(private readonly db: AeraDatabase) {}

  async list(workspaceId: string, period: string): Promise<SalesPlan[]> {
    const rows = await this.db
      .select()
      .from(salesPlans)
      .where(and(eq(salesPlans.workspaceId, workspaceId), eq(salesPlans.period, period)))
    return rows.map(({ workspaceId: _id, ...row }) => ({
      ...row,
      metric: row.metric as SalesPlanMetric,
      updatedAt: new Date(row.updatedAt).toISOString(),
    }))
  }

  async put(workspaceId: string, plan: SalesPlan): Promise<void> {
    await this.db
      .insert(salesPlans)
      .values({ workspaceId, ...plan })
      .onConflictDoUpdate({
        target: [salesPlans.workspaceId, salesPlans.period, salesPlans.ownerKey, salesPlans.metric],
        set: { target: plan.target, updatedAt: plan.updatedAt, updatedBy: plan.updatedBy },
      })
  }

  async remove(workspaceId: string, period: string, ownerKey: string, metric: SalesPlanMetric) {
    await this.db
      .delete(salesPlans)
      .where(
        and(
          eq(salesPlans.workspaceId, workspaceId),
          eq(salesPlans.period, period),
          eq(salesPlans.ownerKey, ownerKey),
          eq(salesPlans.metric, metric),
        ),
      )
  }
}
