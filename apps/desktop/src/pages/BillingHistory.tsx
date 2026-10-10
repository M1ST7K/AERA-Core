import { Card, EmptyState, Spinner, formatMoneyMinor, useI18n } from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { useBillingPayments } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader } from './common'

export function BillingHistoryPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const canManageBilling = workspace.permissions.includes('billing.manage')
  const payments = useBillingPayments(canManageBilling)

  if (!canManageBilling)
    return (
      <div className="page billing-page">
        <PageHeader title={t('billing.history.title')} />
        <Card>
          <EmptyState title={t('billing.ownerOnly')} />
        </Card>
      </div>
    )

  if (payments.isPending) return <Spinner label={t('app.loading')} />
  if (payments.isError)
    return (
      <Card>
        <EmptyState
          title={t('errors.generic')}
          action={
            <button type="button" className="aera-button" onClick={() => void payments.refetch()}>
              {t('app.retry')}
            </button>
          }
        />
      </Card>
    )

  return (
    <div className="page billing-page">
      <PageHeader title={t('billing.history.title')}>
        <Link to="/settings/billing" className="aera-button aera-button--secondary">
          {t('billing.backToCenter')}
        </Link>
      </PageHeader>

      {payments.data.payments.length === 0 ? (
        <Card>
          <EmptyState title={t('billing.history.empty')} body={t('billing.history.emptyBody')} />
        </Card>
      ) : (
        <Card className="billing-history-card">
          <div className="billing-history-scroll">
            <table className="aera-table billing-history-table">
              <thead>
                <tr>
                  <th>{t('billing.history.date')}</th>
                  <th>{t('billing.history.description')}</th>
                  <th className="num">{t('billing.history.amount')}</th>
                  <th>{t('billing.history.status')}</th>
                  <th>{t('billing.history.document')}</th>
                </tr>
              </thead>
              <tbody>
                {payments.data.payments.map((payment) => (
                  <tr key={payment.id}>
                    <td>{new Date(payment.paidAt ?? payment.createdAt).toLocaleString(locale)}</td>
                    <td>{t('billing.history.payment')}</td>
                    <td className="num">
                      {formatMoneyMinor(payment.amountMinor, payment.currency, locale)}
                    </td>
                    <td>
                      <span
                        className={`billing-status-pill billing-status-pill--${payment.status.toLowerCase()}`}
                      >
                        {t(`billing.paymentStatus.${payment.status}`)}
                      </span>
                    </td>
                    <td>
                      {payment.documentUrl ? (
                        <a
                          href={payment.documentUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="link-button"
                        >
                          {t('billing.history.openDocument')}
                        </a>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  )
}
