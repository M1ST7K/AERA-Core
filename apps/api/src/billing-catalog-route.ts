import type { OnSaleCatalog } from '@aera/db'
import {
  AERA2_CATALOG,
  aiCreditRules,
  AERA2_PLAN_TERMS,
  AERA2_YEARLY_DISCOUNT,
  FREE_PLAN_TERMS,
  isBillingCurrency,
  PLAN_TERMS,
  REPRICED_CATALOG,
  REPRICED_PLAN_TERMS,
  REPRICED_YEARLY_DISCOUNT,
  YEARLY_DISCOUNT,
  type BillingCurrency,
} from '@aera/domain'
import type { Hono } from 'hono'
import { HttpError, type Env } from './http'

export type BillingCatalogRouteDeps = {
  read: (at: Date, currency: BillingCurrency) => Promise<OnSaleCatalog | null>
  now?: () => Date
}

/**
 * Public: the price list on sale now, so the website and the cabinet show exactly what checkout
 * sells. Switching to AERA 2.0 in the database switches every screen with it, without a deploy.
 */
export function registerBillingCatalogRoute(app: Hono<Env>, deps: BillingCatalogRouteDeps) {
  const now = deps.now ?? (() => new Date())
  app.get('/billing/catalog', async (c) => {
    const currency = c.req.query('currency') ?? 'RUB'
    if (!isBillingCurrency(currency))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { currency: 'INVALID' })
    const catalog = await deps.read(now(), currency)
    if (!catalog) throw new HttpError(404, 'CATALOG_NOT_ON_SALE', 'errors.billing.unavailable')
    const aera2 = catalog.version === AERA2_CATALOG
    c.header('cache-control', 'public, max-age=60')
    return c.json({
      version: catalog.version,
      currency: catalog.currency,
      yearlyDiscount: aera2
        ? AERA2_YEARLY_DISCOUNT
        : catalog.version === REPRICED_CATALOG
          ? REPRICED_YEARLY_DISCOUNT
          : YEARLY_DISCOUNT,
      plans: catalog.plans.map((plan) => ({
        ...plan,
        terms: aera2
          ? AERA2_PLAN_TERMS[plan.code]
          : catalog.version === REPRICED_CATALOG
            ? {
                externalSources: REPRICED_PLAN_TERMS[plan.code].crm,
                aiCredits: REPRICED_PLAN_TERMS[plan.code].aiRequests,
              }
            : {
                externalSources: PLAN_TERMS[plan.code].crm,
                aiCredits: PLAN_TERMS[plan.code].aiRequests,
              },
      })),
      // The Free plan comes with the newer lists; 2026-10 has none.
      free: aera2
        ? AERA2_PLAN_TERMS.FREE
        : catalog.version === REPRICED_CATALOG
          ? FREE_PLAN_TERMS
          : null,
      packs: catalog.packs,
      /** Versioned credit cost of each AI action, so a screen can show it before charging. */
      creditRules: aiCreditRules(catalog.version),
    })
  })
}
