import { ApiError } from '@aera/api-client'
import { Card, EmptyState, Spinner, formatMoneyMinor, useI18n } from '@aera/ui'
import { Link, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useBillingSummary, useCreateBillingCheckout, usePricing } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader } from './common'

type ExtraSlots = 0 | 1 | 3 | 5 | 9

export function PricingPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const navigate = useNavigate()
  const pricing = usePricing()
  const billing = useBillingSummary()
  const checkout = useCreateBillingCheckout()
  const [extraSlots, setExtraSlots] = useState<ExtraSlots>(0)
  const [error, setError] = useState<string | null>(null)
  const canManageBilling = workspace.permissions.includes('billing.manage')

  if (pricing.isPending || billing.isPending) return <Spinner label={t('app.loading')} />
  if (pricing.isError || billing.isError)
    return (
      <Card>
        <EmptyState
          title={t('errors.generic')}
          action={
            <button
              type="button"
              className="aera-button"
              onClick={() => {
                void pricing.refetch()
                void billing.refetch()
              }}
            >
              {t('app.retry')}
            </button>
          }
        />
      </Card>
    )

  const selectedAddon =
    extraSlots === 0
      ? null
      : pricing.data.crmAddons.find((addon) => addon.extraSlots === extraSlots) ?? null

  const startCheckout = async (planCode: 'START' | 'BUSINESS' | 'PRO') => {
    setError(null)
    try {
      const result = await checkout.mutateAsync({
        selection: {
          planCode,
          billingPeriod: 'MONTH',
          addons: { crmSlots: extraSlots },
        },
        idempotencyKey: `desktop_${crypto.randomUUID()}`,
      })
      if (result.redirectUrl) {
        try {
          window.sessionStorage.setItem(`aera.billing.redirect.${result.id}`, result.redirectUrl)
        } catch {
          // Redirect URL is recoverable from the provider flow; storage is convenience only.
        }
        window.open(result.redirectUrl, '_blank', 'noopener,noreferrer')
      }
      void navigate({
        to: '/billing/result',
        search: { checkoutId: result.id },
      })
    } catch (e) {
      setError(e instanceof ApiError ? e.messageKey : 'errors.generic')
    }
  }

  return (
    <div className="page billing-page">
      <PageHeader title={t('billing.pricing.title')}>
        <Link to="/settings/billing" className="aera-button aera-button--secondary">
          {t('billing.openCenter')}
        </Link>
      </PageHeader>

      <Card variant="premium" className="billing-pricing-hero">
        <div>
          <span className="billing-eyebrow">{t('billing.pricing.eyebrow')}</span>
          <h2>{t('billing.pricing.heading')}</h2>
          <p>{t('billing.pricing.body')}</p>
        </div>
        <div className="billing-addon-picker">
          <label htmlFor="billing-extra-crm">{t('billing.pricing.extraCrm')}</label>
          <select
            id="billing-extra-crm"
            value={extraSlots}
            onChange={(event) => setExtraSlots(Number(event.target.value) as ExtraSlots)}
          >
            <option value={0}>{t('billing.pricing.noAddon')}</option>
            {pricing.data.crmAddons.map((addon) => {
              const price = addon.prices.find((candidate) => candidate.billingPeriod === 'MONTH')
              return (
                <option key={addon.id} value={addon.extraSlots}>
                  {t('billing.pricing.addonOption', {
                    count: addon.extraSlots,
                    price: price
                      ? formatMoneyMinor(price.amountMinor, price.currency, locale)
                      : t('value.unknown'),
                  })}
                </option>
              )
            })}
          </select>
          <span>
            {selectedAddon
              ? t('billing.pricing.totalCapacity', { count: 1 + selectedAddon.extraSlots })
              : t('billing.pricing.includedOne')}
          </span>
        </div>
      </Card>

      {!billing.data.providerConfigured && (
        <div className="billing-notice billing-notice--warning" role="status">
          {t('billing.providerUnavailable')}
        </div>
      )}

      <div className="billing-plan-grid">
        {pricing.data.plans.map((plan) => {
          const price = plan.prices.find((candidate) => candidate.billingPeriod === 'MONTH')
          const current = billing.data.currentPlan?.id === plan.id
          return (
            <Card key={plan.id} className={`billing-plan-card${current ? ' is-current' : ''}`}>
              <div className="billing-plan-card__head">
                <div>
                  <span className="billing-eyebrow">{plan.code}</span>
                  <h2>{plan.name}</h2>
                </div>
                {current && <span className="billing-status-pill">{t('billing.currentPlan')}</span>}
              </div>
              <div className="billing-plan-price">
                {price
                  ? formatMoneyMinor(price.amountMinor, price.currency, locale)
                  : t('value.unknown')}
                <span>{t('billing.perMonth')}</span>
              </div>
              <p>{t('billing.pricing.oneCrmIncluded')}</p>
              <button
                type="button"
                className="aera-button"
                disabled={
                  !canManageBilling ||
                  !billing.data.providerConfigured ||
                  checkout.isPending ||
                  current
                }
                onClick={() => void startCheckout(plan.code)}
              >
                {current
                  ? t('billing.currentPlan')
                  : checkout.isPending
                    ? t('app.loading')
                    : t('billing.pricing.checkout')}
              </button>
            </Card>
          )
        })}
      </div>

      {!canManageBilling && (
        <p className="aera-muted">{t('billing.ownerOnly')}</p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {t(error)}
        </p>
      )}
      <p className="aera-muted billing-footnote">{t('billing.pricing.serverTotal')}</p>
    </div>
  )
}
