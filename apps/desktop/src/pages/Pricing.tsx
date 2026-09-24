import type { PricingCatalogDto, PricingPlanDto } from '@aera/contracts'
import { Card, formatMoneyMinor, useI18n } from '@aera/ui'
import { useState } from 'react'
import { useCheckout, usePricing } from '../queries'
import { PageHeader, QueryView } from './common'

export function PricingPage() {
  const { t, locale } = useI18n()
  const query = usePricing()
  const checkout = useCheckout()
  const [interval, setInterval] = useState<'month' | 'year'>('year')
  const [message, setMessage] = useState<string | null>(null)
  return (
    <div className="page">
      <PageHeader title={t('billing.title')}>
        <div className="aera-toggle" role="group">
          <button
            type="button"
            className={interval === 'month' ? 'is-on' : ''}
            onClick={() => setInterval('month')}
          >
            {t('billing.interval.month')}
          </button>
          <button
            type="button"
            className={interval === 'year' ? 'is-on' : ''}
            onClick={() => setInterval('year')}
          >
            {t('billing.interval.year')}
          </button>
        </div>
      </PageHeader>
      <p className="aera-muted">{t('billing.subtitle')}</p>
      <p className="aera-muted">{t('billing.noCard')}</p>
      {message && <div className="aera-banner">{message}</div>}
      <QueryView query={query}>
        {(catalog) => (
          <>
            <div className="aera-pricing">
              {catalog.plans.map((plan) => (
                <PlanCard
                  key={plan.id}
                  plan={plan}
                  interval={interval}
                  catalog={catalog}
                  onChoose={async () => {
                    setMessage(null)
                    try {
                      if (plan.id === 'enterprise' || plan.monthlyMinor === null) {
                        setMessage(t('billing.contact'))
                        return
                      }
                      const session = await checkout.mutateAsync({
                        kind: 'subscribe',
                        planId: plan.id,
                        interval,
                      })
                      setMessage(
                        t('billing.preview', {
                          price: formatMoneyMinor(session.quote.dueNowMinor, 'RUB', locale),
                        }),
                      )
                    } catch (error) {
                      setMessage(
                        t(
                          error instanceof Error && 'messageKey' in error
                            ? String((error as { messageKey: string }).messageKey)
                            : 'billing.providerUnavailable',
                        ),
                      )
                    }
                  }}
                />
              ))}
            </div>
            <Card>
              <div className="aera-faq">
                <div>
                  <h3>{t('billing.faq.trial')}</h3>
                  <p className="aera-muted">{t('billing.faq.trial.a')}</p>
                </div>
                <div>
                  <h3>{t('billing.faq.crm')}</h3>
                  <p className="aera-muted">{t('billing.faq.crm.a')}</p>
                </div>
                <div>
                  <h3>{t('billing.faq.ai')}</h3>
                  <p className="aera-muted">{t('billing.faq.ai.a')}</p>
                </div>
                <div>
                  <h3>{t('billing.faq.annual')}</h3>
                  <p className="aera-muted">{t('billing.faq.annual.a')}</p>
                </div>
              </div>
            </Card>
          </>
        )}
      </QueryView>
    </div>
  )
}

function PlanCard({
  plan,
  interval,
  catalog,
  onChoose,
}: {
  plan: PricingPlanDto
  interval: 'month' | 'year'
  catalog: PricingCatalogDto
  onChoose: () => void
}) {
  const { t, locale } = useI18n()
  const amount = interval === 'year' ? plan.yearlyMinor : plan.monthlyMinor
  const price =
    amount === null ? t('billing.contact') : formatMoneyMinor(amount, catalog.currency, locale)
  return (
    <Card>
      <div className={`aera-pricing__card${plan.recommended ? ' is-recommended' : ''}`}>
        {plan.recommended && <span className="aera-pricing__badge">{t('billing.popular')}</span>}
        <h2>{t(`billing.plan.${plan.id}`)}</h2>
        <div className="aera-pricing__price">{price}</div>
        {interval === 'year' && plan.yearlyMinor !== null && (
          <div className="aera-muted">{t('billing.yearCharge', { price })}</div>
        )}
        {interval === 'month' && plan.monthlyMinor !== null && (
          <div className="aera-muted">{t('billing.monthCharge', { price })}</div>
        )}
        <ul className="aera-muted">
          <li>{t('billing.crmIncluded')}</li>
          {plan.maxUsers !== null && <li>{t('billing.users', { n: plan.maxUsers })}</li>}
          {plan.maxAiActionsPerPeriod !== null && (
            <li>{t('billing.aiActions', { n: plan.maxAiActionsPerPeriod })}</li>
          )}
          {plan.maxActiveAutomations === null ? (
            <li>{t('billing.automationsUnlimited')}</li>
          ) : (
            <li>{t('billing.automations', { n: plan.maxActiveAutomations })}</li>
          )}
          {plan.historyDays === null ? (
            <li>{t('billing.historyFull')}</li>
          ) : (
            <li>{t('billing.history', { n: plan.historyDays })}</li>
          )}
          {plan.includes.aiPro && <li>{t('billing.includesAiPro')}</li>}
          {plan.includes.analyticsPro && <li>{t('billing.includesAnalyticsPro')}</li>}
        </ul>
        <button type="button" className="aera-button" onClick={() => void onChoose()}>
          {plan.id === 'enterprise' ? t('billing.contact') : t('billing.choose')}
        </button>
      </div>
    </Card>
  )
}
