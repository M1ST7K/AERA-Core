import { aera2CatalogPriceRows, PLAN_CODES, type PlanCode } from '@aera/domain'
import { and, eq, inArray, isNull, lt } from 'drizzle-orm'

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
