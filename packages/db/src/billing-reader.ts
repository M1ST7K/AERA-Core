import {
  aiAllowanceBucket,
  aiCreditRules,
  REPRICED_CATALOG,
  type AiCreditRules,
  type CatalogVersion,
  aiRequestLimit,
  aiRequestUsage as toAiRequestUsage,
  aiUsagePeriod,
  FREE_AI_REQUEST_LIMIT,
  FREE_AI_USAGE_PERIOD,
  isBillingCurrency,
  OPERATOR_UNLIMITED,
  PLAN_CODES,
  AERA2_CATALOG,
  aera2WorkspaceTerms,
  LEGACY_CATALOG,
  isCatalogVersion,
  planAiAllowance,
  type AiConsumeOptions,
  type AiRequestMeter,
  type AiRequestUsage,
  type BillingPeriod,
  type BillingReader,
  type PlanCode,
  type SubscriptionAccessState,
  type SubscriptionStatus,
} from '@aera/domain'
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import {
  aiRequestPackPrices,
  aiRequestUsage,
  aiUsageEvents,
  planPrices,
  plans,
  subscriptionItems,
  subscriptions,
} from './billing-schema'
import { registrationTrials, workspaceOnboarding } from './onboarding-schema'
import { workspaces } from './schema'
import type { AeraDatabase } from './store'

const isoOrNull = (value: string | null): string | null =>
  value === null ? null : new Date(value).toISOString()

const baseItems = alias(subscriptionItems, 'subscription_base_items')
const slotItems = alias(subscriptionItems, 'subscription_slot_items')
const aiPackItems = alias(subscriptionItems, 'subscription_ai_pack_items')
const basePlanPrices = alias(planPrices, 'subscription_base_plan_prices')
const heldPackPrices = alias(aiRequestPackPrices, 'subscription_held_pack_prices')

export type SubscriptionOverviewState = {
  plan: { code: PlanCode; name: string } | null
  status: SubscriptionStatus
  currentPeriodStart: string | null
  currentPeriodEnd: string | null
  trialStart: string | null
  trialEnd: string | null
  cancelAtPeriodEnd: boolean
  canceledAt: string | null
  basePrice: {
    amountMinor: number
    currency: 'RUB' | 'USD'
    billingPeriod: BillingPeriod
    /** Price list the plan was bought from; terms (credits, sources, seats) follow it. */
    catalogVersion?: '2026-10' | '2026-11' | '2026-12'
  } | null
  integrationSlotQuantity: number
  aiRequestPackQuantity: number
  /** Credits in each held pack, or null without packs. */
  aiRequestPackUnit: number | null
}

/** Read-only billing projection. Provider/payment identifiers never leave this adapter. */
export class DrizzleBillingReader implements BillingReader {
  constructor(private readonly db: AeraDatabase) {}

  async getSubscriptionAccess(workspaceId: string): Promise<SubscriptionAccessState | undefined> {
    const [row] = await this.db
      .select({
        workspaceId: workspaces.id,
        status: subscriptions.status,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        trialStartedAt: registrationTrials.trialStartedAt,
        trialEndsAt: registrationTrials.trialEndsAt,
      })
      .from(workspaces)
      .leftJoin(subscriptions, eq(subscriptions.workspaceId, workspaces.id))
      .leftJoin(workspaceOnboarding, eq(workspaceOnboarding.workspaceId, workspaces.id))
      .leftJoin(
        registrationTrials,
        eq(registrationTrials.userId, workspaceOnboarding.granteeUserId),
      )
      .where(eq(workspaces.id, workspaceId))
      .limit(1)

    if (!row) return undefined
    if (row.status === null && row.trialStartedAt === null) return undefined
    // Only a registration trial needs to know: once AERA 2.0 is on sale it ends in Free, not a lock.
    const onSale = row.trialStartedAt !== null && (await aera2OnSale(this.db, new Date()))
    return {
      workspaceId: row.workspaceId,
      status: row.status ?? 'NONE',
      currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
      trialStartedAt: isoOrNull(row.trialStartedAt),
      trialEndsAt: isoOrNull(row.trialEndsAt),
      ...(onSale ? { aera2OnSale: true } : {}),
    }
  }

  async getSubscriptionOverview(workspaceId: string): Promise<SubscriptionOverviewState | null> {
    const [row] = await this.db
      .select({
        planId: subscriptions.planId,
        status: subscriptions.status,
        currentPeriodStart: subscriptions.currentPeriodStart,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        trialStart: subscriptions.trialStart,
        trialEnd: subscriptions.trialEnd,
        cancelAtPeriodEnd: subscriptions.cancelAtPeriodEnd,
        canceledAt: subscriptions.canceledAt,
        planCode: plans.code,
        planName: plans.name,
        baseAmountMinor: basePlanPrices.amountMinor,
        baseCurrency: basePlanPrices.currency,
        baseBillingPeriod: basePlanPrices.billingPeriod,
        baseCatalogVersion: basePlanPrices.catalogVersion,
        slotQuantity: slotItems.quantity,
        aiPackQuantity: aiPackItems.quantity,
        aiPackUnit: heldPackPrices.unitRequests,
      })
      .from(subscriptions)
      .leftJoin(plans, eq(plans.id, subscriptions.planId))
      .leftJoin(
        baseItems,
        and(
          eq(baseItems.subscriptionId, subscriptions.id),
          eq(baseItems.workspaceId, subscriptions.workspaceId),
          eq(baseItems.type, 'BASE_PLAN'),
        ),
      )
      .leftJoin(basePlanPrices, eq(basePlanPrices.id, baseItems.planPriceId))
      .leftJoin(
        slotItems,
        and(
          eq(slotItems.subscriptionId, subscriptions.id),
          eq(slotItems.workspaceId, subscriptions.workspaceId),
          eq(slotItems.type, 'CRM_SLOT'),
        ),
      )
      .leftJoin(
        aiPackItems,
        and(
          eq(aiPackItems.subscriptionId, subscriptions.id),
          eq(aiPackItems.workspaceId, subscriptions.workspaceId),
          eq(aiPackItems.type, 'AI_REQUEST_PACK'),
        ),
      )
      .leftJoin(heldPackPrices, eq(heldPackPrices.id, aiPackItems.aiRequestPackPriceId))
      .where(eq(subscriptions.workspaceId, workspaceId))
      .limit(1)

    if (!row) return null
    if (row.planId !== null && (row.planCode === null || row.planName === null))
      throw new Error('Subscription references a missing billing plan')

    let plan: SubscriptionOverviewState['plan'] = null
    if (row.planCode !== null && row.planName !== null) {
      if (!PLAN_CODES.includes(row.planCode as PlanCode))
        throw new Error(`Unknown billing plan code: ${row.planCode}`)
      plan = { code: row.planCode as PlanCode, name: row.planName }
    }

    const { baseAmountMinor, baseCurrency, baseBillingPeriod } = row
    const basePrice =
      baseAmountMinor !== null &&
      baseCurrency !== null &&
      isBillingCurrency(baseCurrency) &&
      baseBillingPeriod !== null
        ? {
            amountMinor: baseAmountMinor,
            currency: baseCurrency,
            billingPeriod: baseBillingPeriod,
            ...(row.baseCatalogVersion ? { catalogVersion: row.baseCatalogVersion } : {}),
          }
        : null
    if (
      !basePrice &&
      (baseAmountMinor !== null || baseCurrency !== null || baseBillingPeriod !== null)
    )
      throw new Error('Subscription base price projection is incomplete')
    if (baseCurrency !== null && !isBillingCurrency(baseCurrency))
      throw new Error(`Unsupported subscription currency: ${baseCurrency}`)

    return {
      plan,
      status: row.status,
      currentPeriodStart: isoOrNull(row.currentPeriodStart),
      currentPeriodEnd: isoOrNull(row.currentPeriodEnd),
      trialStart: isoOrNull(row.trialStart),
      trialEnd: isoOrNull(row.trialEnd),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      canceledAt: isoOrNull(row.canceledAt),
      basePrice,
      integrationSlotQuantity: row.slotQuantity ?? 0,
      aiRequestPackQuantity: row.aiPackQuantity ?? 0,
      aiRequestPackUnit: row.aiPackQuantity ? (row.aiPackUnit ?? null) : null,
    }
  }
}

const meterAiPackItems = alias(subscriptionItems, 'meter_ai_pack_items')
const meterBaseItems = alias(subscriptionItems, 'meter_base_items')
const meterPlanPrices = alias(planPrices, 'meter_plan_prices')

type MeteringTerms = {
  /** Price list of the paid plan; null without a paid period. */
  catalog: CatalogVersion | null
  limit: number
  periodStart: string
  periodEnd: string
  paid: boolean
  planAllowance: number
}

/** True while a plan price of a list newer than 2026-10 (2026-11 or 2026-12) is on sale. */
async function newListOnSale(db: AeraDatabase, at: Date): Promise<boolean> {
  const iso = at.toISOString()
  const [row] = await db
    .select({ id: planPrices.id })
    .from(planPrices)
    .where(
      and(
        or(
          eq(planPrices.catalogVersion, AERA2_CATALOG),
          eq(planPrices.catalogVersion, REPRICED_CATALOG),
        ),
        lte(planPrices.activeFrom, iso),
        or(isNull(planPrices.activeUntil), gt(planPrices.activeUntil, iso)),
      ),
    )
    .limit(1)
  return row !== undefined
}

/** True while an AERA 2.0 plan price is on sale. */
async function aera2OnSale(db: AeraDatabase, at: Date): Promise<boolean> {
  const iso = at.toISOString()
  const [row] = await db
    .select({ id: planPrices.id })
    .from(planPrices)
    .where(
      and(
        eq(planPrices.catalogVersion, AERA2_CATALOG),
        lte(planPrices.activeFrom, iso),
        or(isNull(planPrices.activeUntil), gt(planPrices.activeUntil, iso)),
      ),
    )
    .limit(1)
  return row !== undefined
}

function hasActivePaidPeriod(input: {
  status: SubscriptionStatus | null
  currentPeriodEnd: string | null
  planCode: string | null
  at: Date
}): input is {
  status: 'ACTIVE'
  currentPeriodEnd: string
  planCode: PlanCode
  at: Date
} {
  if (input.status !== 'ACTIVE') return false
  if (input.planCode === null || !PLAN_CODES.includes(input.planCode as PlanCode)) return false
  if (input.currentPeriodEnd === null) return false
  const periodEnd = Date.parse(input.currentPeriodEnd)
  const now = input.at.getTime()
  return Number.isFinite(periodEnd) && Number.isFinite(now) && periodEnd > now
}

/**
 * PostgreSQL AI request quota. A paid limit is available only while the same ACTIVE paid period
 * that grants product access is still valid. The no-card Revenue Control free tier has one lifetime
 * window of 15 interactions. Historical AI packs stay readable for valid paid subscriptions but
 * are never granted to lapsed/free workspaces.
 */
class AlreadyTaken extends Error {}

export class DrizzleAiRequestMeter implements AiRequestMeter {
  constructor(private readonly db: AeraDatabase) {}

  async getUsage(workspaceId: string, at: Date): Promise<AiRequestUsage> {
    const terms = await this.terms(workspaceId, at)
    const [row] = await this.db
      .select({ used: aiRequestUsage.used })
      .from(aiRequestUsage)
      .where(
        and(
          eq(aiRequestUsage.workspaceId, workspaceId),
          eq(aiRequestUsage.periodStart, terms.periodStart),
        ),
      )
      .limit(1)
    return this.usageFrom(terms, row?.used ?? 0)
  }

  async consume(
    workspaceId: string,
    at: Date,
    options: AiConsumeOptions = {},
  ): Promise<{ allowed: boolean; usage: AiRequestUsage }> {
    const terms = await this.terms(workspaceId, at)
    const units = Math.max(1, Math.floor(options.units ?? 1))
    const force = options.force === true
    const keyedId = options.key ? `ai_usage:${workspaceId}:${options.key}` : null
    if (keyedId && (await this.taken(keyedId)))
      return { allowed: true, usage: await this.getUsage(workspaceId, at) }
    if (!force && units > terms.limit)
      return { allowed: false, usage: await this.getUsage(workspaceId, at) }
    try {
      // Nothing outside `tx` is read inside it: a single-connection database would wait forever.
      const result = await this.db.transaction(async (tx) => {
        const rows = await tx
          .insert(aiRequestUsage)
          .values({
            workspaceId,
            periodStart: terms.periodStart,
            periodEnd: terms.periodEnd,
            used: units,
            updatedAt: at.toISOString(),
          })
          .onConflictDoUpdate({
            target: [aiRequestUsage.workspaceId, aiRequestUsage.periodStart],
            set: { used: sql`${aiRequestUsage.used} + ${units}`, updatedAt: at.toISOString() },
            ...(force
              ? {}
              : { setWhere: sql`${aiRequestUsage.used} + ${units} <= ${terms.limit}` }),
          })
          .returning({ used: aiRequestUsage.used })
        const consumed = rows[0]
        if (!consumed || (!force && consumed.used > terms.limit)) return null
        const usage = this.usageFrom(terms, consumed.used)
        const event = await tx
          .insert(aiUsageEvents)
          .values({
            id: keyedId ?? `ai_usage:${workspaceId}:${terms.periodStart}:${consumed.used}`,
            workspaceId,
            bucket: usage.bucket ?? 'FREE_ALLOWANCE',
            units,
            at: at.toISOString(),
          })
          .onConflictDoNothing({ target: aiUsageEvents.id })
          .returning({ id: aiUsageEvents.id })
        // A concurrent consume with the same key won: undo this increment.
        if (keyedId && !event.length) throw new AlreadyTaken()
        return { allowed: true, usage }
      })
      if (result) return result
      // A concurrent consume with the same key may have taken the last request first.
      if (keyedId && (await this.taken(keyedId)))
        return { allowed: true, usage: await this.getUsage(workspaceId, at) }
      return { allowed: false, usage: await this.getUsage(workspaceId, at) }
    } catch (error) {
      if (error instanceof AlreadyTaken)
        return { allowed: true, usage: await this.getUsage(workspaceId, at) }
      throw error
    }
  }

  private async taken(id: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: aiUsageEvents.id })
      .from(aiUsageEvents)
      .where(eq(aiUsageEvents.id, id))
      .limit(1)
    return Boolean(row)
  }

  private usageFrom(terms: MeteringTerms, used: number): AiRequestUsage {
    return toAiRequestUsage({
      limit: terms.limit,
      used,
      periodStart: terms.periodStart,
      periodEnd: terms.periodEnd,
      bucket: aiAllowanceBucket({
        paid: terms.paid,
        planAllowance: terms.planAllowance,
        usedAfterConsume: Math.max(used, 1),
      }),
    })
  }

  /**
   * Credit charging rules for the workspace now: a paid period follows its own list, so a paid
   * 2026-10 period keeps 2026-10 rules; without a paid plan, the rules of the list on sale.
   */
  async creditRules(workspaceId: string, at: Date): Promise<AiCreditRules> {
    const terms = await this.terms(workspaceId, at)
    if (terms.catalog) return aiCreditRules(terms.catalog)
    return aiCreditRules((await newListOnSale(this.db, at)) ? REPRICED_CATALOG : LEGACY_CATALOG)
  }

  /** AERA 2.0 terms of the workspace (seats, records), or null while it is on the 2026-10 list. */
  async planTerms(workspaceId: string, at: Date): Promise<ReturnType<typeof aera2WorkspaceTerms>> {
    const [row] = await this.db
      .select({
        maxBusinessConnections: workspaces.maxBusinessConnections,
        status: subscriptions.status,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        planCode: plans.code,
        catalogVersion: meterPlanPrices.catalogVersion,
      })
      .from(workspaces)
      .leftJoin(subscriptions, eq(subscriptions.workspaceId, workspaces.id))
      .leftJoin(plans, eq(plans.id, subscriptions.planId))
      .leftJoin(
        meterBaseItems,
        and(
          eq(meterBaseItems.subscriptionId, subscriptions.id),
          eq(meterBaseItems.type, 'BASE_PLAN'),
        ),
      )
      .leftJoin(meterPlanPrices, eq(meterPlanPrices.id, meterBaseItems.planPriceId))
      .where(eq(workspaces.id, workspaceId))
      .limit(1)
    if (!row) return null
    const onSale = await aera2OnSale(this.db, at)
    const paid = hasActivePaidPeriod({
      status: row.status,
      currentPeriodEnd: row.currentPeriodEnd,
      planCode: row.planCode,
      at,
    })
    return aera2WorkspaceTerms({
      paid,
      planCode: paid ? (row.planCode as PlanCode) : null,
      catalog: isCatalogVersion(row.catalogVersion) ? row.catalogVersion : LEGACY_CATALOG,
      aera2OnSale: onSale,
      operatorUnlimited: row.maxBusinessConnections === OPERATOR_UNLIMITED,
    })
  }

  private async terms(workspaceId: string, at: Date): Promise<MeteringTerms> {
    const [row] = await this.db
      .select({
        maxBusinessConnections: workspaces.maxBusinessConnections,
        status: subscriptions.status,
        currentPeriodStart: subscriptions.currentPeriodStart,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        planCode: plans.code,
        catalogVersion: meterPlanPrices.catalogVersion,
        aiRequestPacks: meterAiPackItems.quantity,
        requestsPerPack: aiRequestPackPrices.unitRequests,
      })
      .from(workspaces)
      .leftJoin(subscriptions, eq(subscriptions.workspaceId, workspaces.id))
      .leftJoin(plans, eq(plans.id, subscriptions.planId))
      .leftJoin(
        meterBaseItems,
        and(
          eq(meterBaseItems.subscriptionId, subscriptions.id),
          eq(meterBaseItems.type, 'BASE_PLAN'),
        ),
      )
      .leftJoin(meterPlanPrices, eq(meterPlanPrices.id, meterBaseItems.planPriceId))
      .leftJoin(
        meterAiPackItems,
        and(
          eq(meterAiPackItems.subscriptionId, subscriptions.id),
          eq(meterAiPackItems.type, 'AI_REQUEST_PACK'),
        ),
      )
      .leftJoin(
        aiRequestPackPrices,
        eq(aiRequestPackPrices.id, meterAiPackItems.aiRequestPackPriceId),
      )
      .where(eq(workspaces.id, workspaceId))
      .limit(1)
    if (!row) throw new Error(`Workspace ${workspaceId} not found`)

    const paid = hasActivePaidPeriod({
      status: row.status,
      currentPeriodEnd: row.currentPeriodEnd,
      planCode: row.planCode,
      at,
    })
    const operatorUnlimited = row.maxBusinessConnections === OPERATOR_UNLIMITED

    if (!paid) {
      return {
        limit: operatorUnlimited ? OPERATOR_UNLIMITED : FREE_AI_REQUEST_LIMIT,
        periodStart: FREE_AI_USAGE_PERIOD.start,
        periodEnd: FREE_AI_USAGE_PERIOD.end,
        paid: false,
        planAllowance: FREE_AI_REQUEST_LIMIT,
        catalog: null,
      }
    }

    const period = aiUsagePeriod(
      { currentPeriodStart: row.currentPeriodStart, currentPeriodEnd: row.currentPeriodEnd },
      at,
    )
    const planCode = row.planCode as PlanCode
    const catalog = isCatalogVersion(row.catalogVersion) ? row.catalogVersion : LEGACY_CATALOG
    const planAllowance = planAiAllowance(catalog, planCode)
    return {
      limit: aiRequestLimit({
        planCode,
        catalog,
        aiRequestPacks: row.aiRequestPacks ?? 0,
        ...(row.requestsPerPack ? { requestsPerPack: row.requestsPerPack } : {}),
        operatorUnlimited,
      }),
      periodStart: period.start,
      periodEnd: period.end,
      paid: true,
      planAllowance,
      catalog,
    }
  }
}
