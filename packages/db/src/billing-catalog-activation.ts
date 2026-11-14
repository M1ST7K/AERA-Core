import {
  AERA2_CATALOG,
  aera2CatalogPriceRows,
  LEGACY_CATALOG,
  PLAN_CODES,
  type BillingCurrency,
  type CatalogVersion,
  type PlanCode,
} from '@aera/domain'
import { and, eq, gt, inArray, isNull, lt, lte, or } from 'drizzle-orm'

import { aiRequestPackPrices, planPrices, plans } from './billing-schema'
import type { AeraDatabase } from './store'

export type CatalogActivationResult = {
  activeFrom: string
  planPricesAdded: number
  aiPackPricesAdded: number
  /** RUB 2026-10 plan rows closed at `activeFrom`; their subscriptions keep price and terms. */
  legacyRowsClosed: number
}

/**
 * Start selling AERA 2.0 from `activeFrom`: adds the 2026-11 RUB rows and closes the 2026-10 RUB
 * plan rows at the same moment, so new checkouts get the new list and existing subscriptions keep
 * the price row and terms they were bought on. Packs follow the plan's list, so 2026-10 packs stay
 * on sale for 2026-10 subscribers. USD stays on its current list. Running it twice is safe.
 * This is never run by a deploy: new public prices need the owner's explicit decision.
 */
export async function activateAera2Catalog(
  db: AeraDatabase,
  activeFrom: string,
): Promise<CatalogActivationResult> {
  if (Number.isNaN(Date.parse(activeFrom))) throw new Error('activeFrom must be an ISO time')
  const rows = aera2CatalogPriceRows(new Date(activeFrom).toISOString())
  return db.transaction(async (tx) => {
    const planRows = await tx
      .select({ id: plans.id, code: plans.code })
      .from(plans)
      .where(inArray(plans.code, [...PLAN_CODES]))
    const planIdByCode = new Map(planRows.map((row) => [row.code as PlanCode, row.id]))
    for (const code of PLAN_CODES)
      if (!planIdByCode.has(code)) throw new Error(`Plan ${code} is missing`)

    const closedPlans = await tx
      .update(planPrices)
      .set({ activeUntil: rows.planPrices[0]!.activeFrom })
      .where(
        and(
          eq(planPrices.currency, 'RUB'),
          eq(planPrices.catalogVersion, '2026-10'),
          isNull(planPrices.activeUntil),
          lt(planPrices.activeFrom, rows.planPrices[0]!.activeFrom),
        ),
      )
      .returning({ id: planPrices.id })
    const addedPlans = await tx
      .insert(planPrices)
      .values(
        rows.planPrices.map((row) => ({
          id: row.id,
          planId: planIdByCode.get(row.planCode)!,
          currency: row.currency,
          amountMinor: row.amountMinor,
          billingPeriod: row.billingPeriod,
          activeFrom: row.activeFrom,
          catalogVersion: row.catalogVersion,
        })),
      )
      .onConflictDoNothing()
      .returning({ id: planPrices.id })
    const addedPacks = await tx
      .insert(aiRequestPackPrices)
      .values(rows.aiPackPrices)
      .onConflictDoNothing()
      .returning({ id: aiRequestPackPrices.id })
    return {
      activeFrom: rows.planPrices[0]!.activeFrom,
      planPricesAdded: addedPlans.length,
      aiPackPricesAdded: addedPacks.length,
      legacyRowsClosed: closedPlans.length,
    }
  })
}

export type OnSaleCatalog = {
  version: CatalogVersion
  currency: BillingCurrency
  plans: Array<{ code: PlanCode; monthlyMinor: number | null; yearlyMinor: number | null }>
  packs: Array<{ credits: number; monthlyMinor: number | null; yearlyMinor: number | null }>
}

/**
 * The price list on sale now in one currency: the plans' current rows, and the packs of the same
 * list. While AERA 2.0 is not started this is the 2026-10 list, exactly as checkout sells it.
 */
export async function readOnSaleCatalog(
  db: AeraDatabase,
  at: Date,
  currency: BillingCurrency,
): Promise<OnSaleCatalog | null> {
  const iso = at.toISOString()
  const rows = await db
    .select({
      code: plans.code,
      amountMinor: planPrices.amountMinor,
      period: planPrices.billingPeriod,
      catalogVersion: planPrices.catalogVersion,
    })
    .from(planPrices)
    .innerJoin(plans, eq(plans.id, planPrices.planId))
    .where(
      and(
        eq(planPrices.currency, currency),
        eq(plans.active, true),
        lte(planPrices.activeFrom, iso),
        or(isNull(planPrices.activeUntil), gt(planPrices.activeUntil, iso)),
      ),
    )
  if (rows.length === 0) return null
  const version = rows.some((row) => row.catalogVersion === AERA2_CATALOG)
    ? AERA2_CATALOG
    : LEGACY_CATALOG
  const own = rows.filter((row) => row.catalogVersion === version)
  const packRows = await db
    .select({
      credits: aiRequestPackPrices.unitRequests,
      amountMinor: aiRequestPackPrices.amountMinor,
      period: aiRequestPackPrices.billingPeriod,
    })
    .from(aiRequestPackPrices)
    .where(
      and(
        eq(aiRequestPackPrices.currency, currency),
        eq(aiRequestPackPrices.catalogVersion, version),
        lte(aiRequestPackPrices.activeFrom, iso),
        or(isNull(aiRequestPackPrices.activeUntil), gt(aiRequestPackPrices.activeUntil, iso)),
      ),
    )
  const amount = <T extends { period: string; amountMinor: number }>(list: T[], period: string) =>
    list.find((row) => row.period === period)?.amountMinor ?? null
  const credits = [...new Set(packRows.map((row) => row.credits))].sort((a, b) => a - b)
  return {
    version,
    currency,
    plans: PLAN_CODES.flatMap((code) => {
      const mine = own.filter((row) => row.code === code)
      return mine.length
        ? [{ code, monthlyMinor: amount(mine, 'MONTH'), yearlyMinor: amount(mine, 'YEAR') }]
        : []
    }),
    packs: credits.map((value) => {
      const mine = packRows.filter((row) => row.credits === value)
      return {
        credits: value,
        monthlyMinor: amount(mine, 'MONTH'),
        yearlyMinor: amount(mine, 'YEAR'),
      }
    }),
  }
}
