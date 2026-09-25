import { Card, FunnelBars, MetricCard, useI18n } from '@aera/ui'
import { useFunnel } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader, QueryView } from './common'

const PRIMARY_FUNNEL_METRICS = new Set([
  'sessions',
  'new_intents',
  'committed_outcomes',
  'completed_outcomes',
])

export function FunnelPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useFunnel()
  return (
    <QueryView query={query}>
      {(d) => {
        const primaryMetrics = d.metrics.filter((m) => PRIMARY_FUNNEL_METRICS.has(m.key))
        const secondaryMetrics = d.metrics.filter((m) => !PRIMARY_FUNNEL_METRICS.has(m.key))
        return (
          <div className="page funnel-page">
            <PageHeader title={t('nav.funnel')} />
            <Card title={t('funnel.title')} className="funnel-overview-card">
              <FunnelBars stages={d.stages} />
            </Card>
            <div className="funnel-primary-grid">
              {primaryMetrics.map((m) => (
                <MetricCard key={m.key} metric={m} currency={workspace.baseCurrency} compact />
              ))}
            </div>
            <div className="funnel-secondary-grid">
              {secondaryMetrics.map((m) => (
                <MetricCard key={m.key} metric={m} currency={workspace.baseCurrency} compact />
              ))}
            </div>
          </div>
        )
      }}
    </QueryView>
  )
}
