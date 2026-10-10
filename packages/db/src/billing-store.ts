import { PaymentConflictError, type BillingRepository } from '@aera/billing'
import {
  assertSubscriptionItemPricing,
  type CrmAddonPrice,
  IntegrationSlot,
  Plan,
  PlanPrice,
  Subscription,
  SubscriptionItem,
} from '@aera/domain'
import { and, asc, eq } from 'drizzle-orm'
import type { AeraDatabase } from './store'
import * as s from './schema'

const iso = (value: string): string => new Date(value).toISOString()
const isoOrNull = (value: string | null): string | null => (value === null ? null : iso(value))

function plan(row: typeof s.plans.$inferSelect): Plan {
  return {
    id: row.id,
    code: row.code as Plan['code'],
    name: row.name,
    active: row.active,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function planPrice(row: typeof s.planPrices.$inferSelect): PlanPrice {
  return {
    id: row.id,
    planId: row.planId,
    currency: row.currency as 'RUB',
    amountMinor: row.amountMinor,
    billingPeriod: row.billingPeriod,
    activeFrom: iso(row.activeFrom),
    activeUntil: isoOrNull(row.activeUntil),
    createdAt: iso(row.createdAt),
  }
}

function crmAddonPrice(row: typeof s.crmAddonPrices.$inferSelect): CrmAddonPrice {
  return {
    id: row.id,
    code: row.code as CrmAddonPrice['code'],
    extraSlots: row.extraSlots,
    currency: row.currency as 'RUB',
    amountMinor: row.amountMinor,
    billingPeriod: row.billingPeriod,
    activeFrom: iso(row.activeFrom),
    activeUntil: isoOrNull(row.activeUntil),
    createdAt: iso(row.createdAt),
  }
}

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

function item(row: typeof s.subscriptionItems.$inferSelect): SubscriptionItem {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionId: row.subscriptionId,
    type: row.type,
    planPriceId: row.planPriceId,
    addonPriceId: row.addonPriceId,
    quantity: row.quantity,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

function slot(row: typeof s.integrationSlots.$inferSelect): IntegrationSlot {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    subscriptionItemId: row.subscriptionItemId,
    status: row.status,
    assignedIntegrationId: row.assignedIntegrationId,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  }
}

export class DrizzleBillingRepository implements BillingRepository {
  constructor(private readonly db: AeraDatabase) {}

  async listPlans(): Promise<Plan[]> {
    return (await this.db.select().from(s.plans).orderBy(asc(s.plans.code))).map(plan)
  }

  async listPlanPrices(): Promise<PlanPrice[]> {
    return (await this.db.select().from(s.planPrices).orderBy(asc(s.planPrices.activeFrom))).map(
      planPrice,
    )
  }

  async listCrmAddonPrices(): Promise<CrmAddonPrice[]> {
    return (
      await this.db
        .select()
        .from(s.crmAddonPrices)
        .orderBy(asc(s.crmAddonPrices.activeFrom), asc(s.crmAddonPrices.extraSlots))
    ).map(crmAddonPrice)
  }

  async getSubscription(workspaceId: string): Promise<Subscription | null> {
    const [row] = await this.db
      .select()
      .from(s.subscriptions)
      .where(eq(s.subscriptions.workspaceId, workspaceId))
      .limit(1)
    return row ? subscription(row) : null
  }

  async saveSubscription(value: Subscription): Promise<void> {
    await this.db.transaction(async (tx) => {
      // Workspace lifecycle and billing lifecycle share this row lock. A delete first moves the
      // workspace to suspended, then validates billing, so a concurrent resume either commits
      // before that fence (and deletion sees it) or is rejected before touching the provider.
      const [workspace] = await tx
        .select({ status: s.workspaces.status })
        .from(s.workspaces)
        .where(eq(s.workspaces.id, value.workspaceId))
        .for('update')
        .limit(1)
      if (!workspace) throw new PaymentConflictError('WORKSPACE_INACTIVE')

      const [existing] = await tx
        .select()
        .from(s.subscriptions)
        .where(eq(s.subscriptions.workspaceId, value.workspaceId))
        .limit(1)

      const terminal = value.status === 'CANCELED' || value.status === 'EXPIRED'
      const resumesRecurringBilling =
        existing !== undefined && existing.cancelAtPeriodEnd && !value.cancelAtPeriodEnd && !terminal
      const commerciallyEnablingDeletedWorkspace =
        workspace.status === 'deleted' &&
        !terminal &&
        (value.status === 'ACTIVE' ||
          value.status === 'PAST_DUE' ||
          value.status === 'GRACE_PERIOD' ||
          !value.cancelAtPeriodEnd)
      if (
        commerciallyEnablingDeletedWorkspace ||
        (workspace.status !== 'active' && resumesRecurringBilling)
      )
        throw new PaymentConflictError('WORKSPACE_INACTIVE')

      if (existing) {
        if (existing.id !== value.id) return
        await tx
          .update(s.subscriptions)
          .set({
            planId: value.planId,
            status: value.status,
            currentPeriodStart: value.currentPeriodStart,
            currentPeriodEnd: value.currentPeriodEnd,
            trialStart: value.trialStart,
            trialEnd: value.trialEnd,
            cancelAtPeriodEnd: value.cancelAtPeriodEnd,
            canceledAt: value.canceledAt,
            providerCustomerId: value.providerCustomerId,
            providerSubscriptionId: value.providerSubscriptionId,
            providerStateUpdatedAt: value.providerStateUpdatedAt,
            updatedAt: value.updatedAt,
          })
          .where(
            and(eq(s.subscriptions.id, value.id), eq(s.subscriptions.workspaceId, value.workspaceId)),
          )
        return
      }

      if (workspace.status === 'deleted') throw new PaymentConflictError('WORKSPACE_INACTIVE')
      await tx
        .insert(s.subscriptions)
        .values(value)
        .onConflictDoNothing({ target: s.subscriptions.workspaceId })
    })
  }

  async listSubscriptionItems(workspaceId: string): Promise<SubscriptionItem[]> {
    return (
      await this.db
        .select()
        .from(s.subscriptionItems)
        .where(eq(s.subscriptionItems.workspaceId, workspaceId))
        .orderBy(asc(s.subscriptionItems.createdAt))
    ).map(item)
  }

  async saveSubscriptionItem(value: SubscriptionItem): Promise<void> {
    assertSubscriptionItemPricing(value)
    await this.db.transaction(async (tx) => {
      const [parent] = await tx
        .select({ id: s.subscriptions.id, planId: s.subscriptions.planId })
        .from(s.subscriptions)
        .where(
          and(
            eq(s.subscriptions.id, value.subscriptionId),
            eq(s.subscriptions.workspaceId, value.workspaceId),
          ),
        )
        .limit(1)
      if (!parent) throw new Error('Subscription item parent is outside workspace')

      if (value.type === 'BASE_PLAN') {
        const [price] = await tx
          .select({ planId: s.planPrices.planId })
          .from(s.planPrices)
          .where(eq(s.planPrices.id, value.planPriceId!))
          .limit(1)
        if (!price || parent.planId === null || price.planId !== parent.planId)
          throw new Error('BASE_PLAN price does not match subscription plan')
      } else if (value.quantity > 1) {
        const [addon] = await tx
          .select({ extraSlots: s.crmAddonPrices.extraSlots })
          .from(s.crmAddonPrices)
          .where(eq(s.crmAddonPrices.id, value.addonPriceId!))
          .limit(1)
        if (!addon || addon.extraSlots !== value.quantity - 1)
          throw new Error('CRM_SLOT add-on price does not match slot quantity')
      }

      const [existing] = await tx
        .select({
          workspaceId: s.subscriptionItems.workspaceId,
          subscriptionId: s.subscriptionItems.subscriptionId,
          type: s.subscriptionItems.type,
        })
        .from(s.subscriptionItems)
        .where(eq(s.subscriptionItems.id, value.id))
        .limit(1)
      if (
        existing &&
        (existing.workspaceId !== value.workspaceId ||
          existing.subscriptionId !== value.subscriptionId ||
          existing.type !== value.type)
      )
        throw new Error('Subscription item identity mutation rejected')

      await tx
        .insert(s.subscriptionItems)
        .values(value)
        .onConflictDoUpdate({
          target: s.subscriptionItems.id,
          set: {
            planPriceId: value.planPriceId,
            addonPriceId: value.addonPriceId,
            quantity: value.quantity,
            updatedAt: value.updatedAt,
          },
        })
    })
  }

  async listIntegrationSlots(workspaceId: string): Promise<IntegrationSlot[]> {
    return (
      await this.db
        .select()
        .from(s.integrationSlots)
        .where(eq(s.integrationSlots.workspaceId, workspaceId))
        .orderBy(asc(s.integrationSlots.createdAt))
    ).map(slot)
  }

  async saveIntegrationSlot(value: IntegrationSlot): Promise<void> {
    await this.db.transaction(async (tx) => {
      if (value.subscriptionItemId) {
        const [source] = await tx
          .select({ id: s.subscriptionItems.id, type: s.subscriptionItems.type })
          .from(s.subscriptionItems)
          .where(
            and(
              eq(s.subscriptionItems.id, value.subscriptionItemId),
              eq(s.subscriptionItems.workspaceId, value.workspaceId),
            ),
          )
          .limit(1)
        if (!source || source.type !== 'CRM_SLOT')
          throw new Error('Integration slot source is outside workspace or is not CRM_SLOT')
      }

      if (value.assignedIntegrationId) {
        const [connection] = await tx
          .select({ id: s.connections.id, kind: s.connections.kind })
          .from(s.connections)
          .where(
            and(
              eq(s.connections.id, value.assignedIntegrationId),
              eq(s.connections.workspaceId, value.workspaceId),
            ),
          )
          .limit(1)
        if (!connection || connection.kind !== 'business')
          throw new Error(
            'Integration slot assignment must target a business integration in workspace',
          )
      }

      const [existing] = await tx
        .select({ workspaceId: s.integrationSlots.workspaceId })
        .from(s.integrationSlots)
        .where(eq(s.integrationSlots.id, value.id))
        .limit(1)
      if (existing && existing.workspaceId !== value.workspaceId)
        throw new Error('Cross-workspace integration slot mutation rejected')

      await tx
        .insert(s.integrationSlots)
        .values(value)
        .onConflictDoUpdate({
          target: s.integrationSlots.id,
          set: {
            subscriptionItemId: value.subscriptionItemId,
            status: value.status,
            assignedIntegrationId: value.assignedIntegrationId,
            updatedAt: value.updatedAt,
          },
        })
    })
  }
}
