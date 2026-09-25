import { Card, MetricCard, useI18n } from '@aera/ui'
import { useRevenue } from '../queries'
import { PageHeader, QueryView } from './common'

const CUSTOMER_METRICS = new Set([
  'customers',
  'repeat_customer_rate',
  'avg_verified_revenue_per_completed',
])

export function CustomersPage() {
  const { t } = useI18n()
  const query = useRevenue()
  return (
    <QueryView query={query}>
      {(d) => (
        <div className="page customers-page">
          <PageHeader title={t('customers.title')} />
          <div className="customers-summary-grid">
            {d.metrics
              .filter((m) => CUSTOMER_METRICS.has(m.key))
              .map((m) => (
                <MetricCard key={m.key} metric={m} currency={d.currency} />
              ))}
          </div>
          <Card className="customer-placeholder">
            <div className="customer-placeholder__mark" aria-hidden="true">
              C
            </div>
            <div>
              <h2>{t('customers.profileTitle')}</h2>
              <p>{t('customers.note')}</p>
            </div>
          </Card>
        </div>
      )}
    </QueryView>
  )
}
