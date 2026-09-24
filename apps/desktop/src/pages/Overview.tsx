import {
  Card,
  ConnectionCard,
  EmptyState,
  FunnelBars,
  MetricCard,
  SeverityBadge,
  useI18n,
} from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { useDashboard } from '../queries'
import { InsightItem, PageHeader, QueryView, SourcesTable } from './common'

export function OverviewPage() {
  const { t } = useI18n()
  const query = useDashboard()
  return (
    <QueryView query={query}>
      {(d) => {
        const now = new Date(d.generatedAt)
        const severities = (['critical', 'high', 'medium'] as const).filter(
          (s) => d.dataQuality.bySeverity[s] > 0,
        )
        return (
          <div className="page">
            <PageHeader title={t('nav.overview')} />
            <div className="kpi-grid">
              {d.kpis.map((kpi) => (
                <MetricCard key={kpi.key} metric={kpi} currency={d.workspace.baseCurrency} />
              ))}
            </div>
            <div className="grid-2">
              <Card
                title={t('funnel.title')}
                actions={<Link to="/funnel">{t('insights.open')} →</Link>}
              >
                <FunnelBars stages={d.funnel} />
              </Card>
              <Card
                title={t('insights.title')}
                actions={<Link to="/insights">{t('insights.open')} →</Link>}
              >
                {d.insights.length === 0 ? (
                  <EmptyState title={t('insights.empty')} />
                ) : (
                  <div className="insight-list">
                    {d.insights.map((i) => (
                      <InsightItem key={i.id} insight={i} />
                    ))}
                  </div>
                )}
              </Card>
            </div>
            <Card
              title={t('sources.title')}
              actions={<Link to="/sources">{t('insights.open')} →</Link>}
            >
              <SourcesTable rows={d.topSources} currency={d.workspace.baseCurrency} />
            </Card>
            <Card
              title={t('integrations.title')}
              actions={
                <span className="row-gap">
                  {severities.map((s) => (
                    <Link key={s} to="/data-quality">
                      <SeverityBadge severity={s} /> {d.dataQuality.bySeverity[s]}
                    </Link>
                  ))}
                </span>
              }
            >
              <div className="connection-grid">
                {d.connections.map((c) => (
                  <ConnectionCard key={c.id} connection={c} now={now} />
                ))}
              </div>
            </Card>
          </div>
        )
      }}
    </QueryView>
  )
}
