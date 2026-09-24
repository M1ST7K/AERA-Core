import { Card, MetricCard, formatRatio, useI18n } from '@aera/ui'
import { useSources } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader, QueryView, SourcesTable } from './common'

export function SourcesPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const query = useSources()
  return (
    <QueryView query={query}>
      {(d) => (
        <div className="page">
          <PageHeader title={t('nav.sources')} />
          <div className="kpi-grid kpi-grid--narrow">
            <MetricCard metric={d.coverage} currency={workspace.baseCurrency} />
          </div>
          <Card title={t('sources.title')}>
            <p className="aera-muted note">
              {t('sources.coverageNote', { percent: formatRatio(d.coverage.value, locale, 0) })}
            </p>
            <SourcesTable rows={d.rows} currency={workspace.baseCurrency} />
          </Card>
        </div>
      )}
    </QueryView>
  )
}
