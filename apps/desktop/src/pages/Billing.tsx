import { ApiError } from '@aera/api-client'
import { Card, formatMoneyMinor, useI18n } from '@aera/ui'
import { useBilling, useBillingCancel, useBillingReactivate } from '../queries'
import { PageHeader, QueryView } from './common'

export function BillingPage() {
  const { t, locale } = useI18n()
  const query = useBilling()
  const cancel = useBillingCancel()
  const reactivate = useBillingReactivate()
  return (
    <div className="page">
      <PageHeader title={t('billing.page.title')} />
      <QueryView query={query}>
        {(billing) => (
          <>
            {billing.exempt && <div className="aera-banner">{t('billing.demoExempt')}</div>}
            {billing.status === 'paused' && (
              <div className="aera-banner">
                <strong>{t('billing.trialEnded')}</strong>
                <p>{t('billing.trialEnded.body')}</p>
              </div>
            )}
            {billing.trialDaysRemaining !== null && (
              <div className="aera-banner">
                {t('billing.trialLeft', { n: billing.trialDaysRemaining })}
              </div>
            )}
            {billing.usage.warning !== null && (
              <div className="aera-banner">{t(`billing.usage.${billing.usage.warning}`)}</div>
            )}
            <Card>
              <p>
                {t(`billing.status.${billing.status}`)}
                {billing.planId ? ` · ${t(`billing.plan.${billing.planId}`)}` : ''}
              </p>
              <p>{t('billing.crmStatus', { used: billing.crm.used, max: billing.crm.max })}</p>
              <p>
                {t('billing.usage', {
                  used: billing.usage.aiActionsUsed,
                  limit: billing.usage.aiActionsLimit,
                })}
              </p>
              <p>{t('billing.autoTopUp.off')}</p>
              {billing.currentPeriodEnd && billing.cancelAtPeriodEnd && (
                <p>{t('billing.cancelUntil', { date: billing.currentPeriodEnd.slice(0, 10) })}</p>
              )}
              {billing.status === 'active' && (
                <button
                  type="button"
                  className="aera-button"
                  onClick={() => void cancel.mutateAsync()}
                >
                  {t('billing.cancel')}
                </button>
              )}
              {billing.status === 'canceling' && (
                <button
                  type="button"
                  className="aera-button"
                  onClick={() => void reactivate.mutateAsync()}
                >
                  {t('billing.reactivate')}
                </button>
              )}
            </Card>
            <Card>
              <h2>{t('billing.addons')}</h2>
              <ul>
                {(['ai_pro', 'analytics_pro', 'call_intelligence', 'white_label'] as const).map(
                  (id) => (
                    <li key={id}>
                      {t(`billing.addon.${id}`)}:{' '}
                      {billing.addons[id] ||
                      billing.entitlements[
                        id === 'ai_pro'
                          ? 'aiPro'
                          : id === 'analytics_pro'
                            ? 'analyticsPro'
                            : id === 'call_intelligence'
                              ? 'callIntelligence'
                              : 'whiteLabel'
                      ]
                        ? '✓'
                        : '—'}
                    </li>
                  ),
                )}
              </ul>
            </Card>
            <Card>
              <h2>{t('billing.invoices')}</h2>
              {billing.invoices.length === 0 ? (
                <p className="aera-muted">{t('billing.invoices.empty')}</p>
              ) : (
                <table className="aera-table">
                  <tbody>
                    {billing.invoices.map((invoice) => (
                      <tr key={invoice.id}>
                        <td>{invoice.createdAt.slice(0, 10)}</td>
                        <td>{formatMoneyMinor(invoice.amountMinor, invoice.currency, locale)}</td>
                        <td>{invoice.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
            {cancel.isError && (
              <p className="aera-muted">
                {t(cancel.error instanceof ApiError ? cancel.error.messageKey : 'errors.generic')}
              </p>
            )}
          </>
        )}
      </QueryView>
    </div>
  )
}
