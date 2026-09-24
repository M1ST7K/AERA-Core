import type { AddonSelection, AutoTopUp, BillingAccount, BillingUsage } from '@aera/domain'
import type { BillingEvent, BillingInvoice, BillingRepository } from '@aera/billing'
import { and, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

export class DrizzleBillingRepository implements BillingRepository {
  constructor(private readonly db: AeraDatabase) {}

  async getAccount(workspaceId: string): Promise<BillingAccount | null> {
    const [row] = await this.db
      .select()
      .from(s.billingAccounts)
      .where(eq(s.billingAccounts.workspaceId, workspaceId))
    return row ? toAccount(row) : null
  }

  async saveAccount(account: BillingAccount): Promise<void> {
    const values = fromAccount(account)
    const { workspaceId: _id, ...update } = values
    await this.db
      .insert(s.billingAccounts)
      .values(values)
      .onConflictDoUpdate({
        target: s.billingAccounts.workspaceId,
        set: update,
        setWhere: eq(s.billingAccounts.workspaceId, account.workspaceId),
      })
  }

  async getUsage(workspaceId: string, periodStart: string): Promise<BillingUsage | null> {
    const [row] = await this.db
      .select()
      .from(s.billingUsage)
      .where(
        and(
          eq(s.billingUsage.workspaceId, workspaceId),
          eq(s.billingUsage.periodStart, periodStart),
        ),
      )
    return row
      ? {
          workspaceId: row.workspaceId,
          periodStart: new Date(row.periodStart).toISOString(),
          periodEnd: new Date(row.periodEnd).toISOString(),
          aiActionsUsed: row.aiActionsUsed,
          automationExecutionsUsed: row.automationExecutionsUsed,
        }
      : null
  }

  async saveUsage(usage: BillingUsage): Promise<void> {
    await this.db
      .insert(s.billingUsage)
      .values(usage)
      .onConflictDoUpdate({
        target: [s.billingUsage.workspaceId, s.billingUsage.periodStart],
        set: {
          periodEnd: usage.periodEnd,
          aiActionsUsed: usage.aiActionsUsed,
          automationExecutionsUsed: usage.automationExecutionsUsed,
        },
        setWhere: eq(s.billingUsage.workspaceId, usage.workspaceId),
      })
  }

  async listInvoices(workspaceId: string): Promise<BillingInvoice[]> {
    const rows = await this.db
      .select()
      .from(s.billingInvoices)
      .where(eq(s.billingInvoices.workspaceId, workspaceId))
    return rows.map((row) => ({
      ...row,
      hostedUrl: row.hostedUrl,
      createdAt: new Date(row.createdAt).toISOString(),
      currency: 'RUB',
      status: row.status as BillingInvoice['status'],
    }))
  }

  async saveInvoice(invoice: BillingInvoice): Promise<void> {
    const { id: _id, workspaceId: _ws, ...update } = invoice
    await this.db
      .insert(s.billingInvoices)
      .values(invoice)
      .onConflictDoUpdate({
        target: s.billingInvoices.id,
        set: update,
        setWhere: eq(s.billingInvoices.workspaceId, invoice.workspaceId),
      })
  }

  async appendEvent(event: BillingEvent): Promise<boolean> {
    try {
      await this.db.insert(s.billingEvents).values(event)
      return true
    } catch (error) {
      if (pgCode(error) === '23505') return false
      throw error
    }
  }

  async getEventByProviderId(providerEventId: string): Promise<BillingEvent | null> {
    const [row] = await this.db
      .select()
      .from(s.billingEvents)
      .where(eq(s.billingEvents.providerEventId, providerEventId))
    return row
      ? {
          ...row,
          at: new Date(row.at).toISOString(),
          type: row.type as BillingEvent['type'],
          details: row.details as BillingEvent['details'],
        }
      : null
  }
}

function toAccount(row: typeof s.billingAccounts.$inferSelect): BillingAccount {
  return {
    workspaceId: row.workspaceId,
    exempt: row.exempt,
    status: row.status as BillingAccount['status'],
    planId: (row.planId as BillingAccount['planId']) ?? null,
    interval: (row.interval as BillingAccount['interval']) ?? null,
    trialStartedAt: row.trialStartedAt ? new Date(row.trialStartedAt).toISOString() : null,
    trialEndsAt: row.trialEndsAt ? new Date(row.trialEndsAt).toISOString() : null,
    currentPeriodStart: row.currentPeriodStart
      ? new Date(row.currentPeriodStart).toISOString()
      : null,
    currentPeriodEnd: row.currentPeriodEnd ? new Date(row.currentPeriodEnd).toISOString() : null,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    scheduledPlanId: (row.scheduledPlanId as BillingAccount['scheduledPlanId']) ?? null,
    scheduledInterval: (row.scheduledInterval as BillingAccount['scheduledInterval']) ?? null,
    crmPackageId: row.crmPackageId as BillingAccount['crmPackageId'],
    addons: row.addons as AddonSelection,
    scheduledAddons: row.scheduledAddons as AddonSelection | null,
    autoTopUp: row.autoTopUp as AutoTopUp,
    extraAiActions: row.extraAiActions,
    retentionDays: row.retentionDays,
    pastDueSince: row.pastDueSince ? new Date(row.pastDueSince).toISOString() : null,
    providerCustomerId: row.providerCustomerId,
    providerSubscriptionId: row.providerSubscriptionId,
  }
}

function fromAccount(account: BillingAccount) {
  return {
    workspaceId: account.workspaceId,
    exempt: account.exempt,
    status: account.status,
    planId: account.planId,
    interval: account.interval,
    trialStartedAt: account.trialStartedAt,
    trialEndsAt: account.trialEndsAt,
    currentPeriodStart: account.currentPeriodStart,
    currentPeriodEnd: account.currentPeriodEnd,
    cancelAtPeriodEnd: account.cancelAtPeriodEnd,
    scheduledPlanId: account.scheduledPlanId,
    scheduledInterval: account.scheduledInterval,
    crmPackageId: account.crmPackageId,
    addons: account.addons,
    scheduledAddons: account.scheduledAddons,
    autoTopUp: account.autoTopUp,
    extraAiActions: account.extraAiActions,
    retentionDays: account.retentionDays,
    pastDueSince: account.pastDueSince,
    providerCustomerId: account.providerCustomerId,
    providerSubscriptionId: account.providerSubscriptionId,
    updatedAt: new Date().toISOString(),
  }
}

function pgCode(error: unknown): string | undefined {
  for (let e: unknown = error; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}
