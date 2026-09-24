import { Card, FunnelBars, MetricCard, useI18n } from '@aera/ui'
import { useFunnel } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader, QueryView } from './common'

export function FunnelPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useFunnel()
  return (
    <QueryView query={query}>
      {(d) => (
        <div className="page">
          <PageHeader title={t('nav.funnel')} />
          <Card title={t('funnel.title')}>
            <FunnelBars stages={d.stages} />
          </Card>
          <div className="metric-grid">
            {d.metrics.map((m) => (
              <MetricCard key={m.key} metric={m} currency={workspace.baseCurrency} compact />
            ))}
          </div>
        </div>
      )}
    </QueryView>
  )
}
