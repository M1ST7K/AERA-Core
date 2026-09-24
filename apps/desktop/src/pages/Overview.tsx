import {
  Card,
  ConnectionCard,
  EmptyState,
  FunnelBars,
  MetricCard,
  SeverityBadge,
  formatAgo,
  useI18n,
} from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { useDashboard } from '../queries'
import { useWorkspace } from '../state'
import { InsightItem, PageHeader, QueryView, SourcesTable, SyncStateBadge } from './common'

export function OverviewPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useDashboard()
  return (
    <QueryView query={query}>
      {(d) => {
        const now = new Date(d.generatedAt)
        const severities = (['critical', 'high', 'medium'] as const).filter(
          (s) => d.dataQuality.bySeverity[s] > 0,
        )
        const business = d.connections.filter((c) => c.kind === 'business')
        if (business.length === 0 && !d.workspace.isDemo) {
          return (
            <div className="page">
              <PageHeader title={t('nav.overview')} />
              <Card>
                <EmptyState
                  title={t('overview.empty.title')}
                  body={t('overview.empty.body', {
                    count: workspace.expectedBusinessSources ?? 1,
                  })}
                  action={
                    workspace.role !== 'viewer' ? (
                      <Link
                        to="/integrations/new"
                        className="aera-button"
                        data-testid="overview-add-source"
                      >
                        {t('integrations.addSource')}
                      </Link>
                    ) : undefined
                  }
                />
              </Card>
            </div>
          )
        }
        const lastSyncs = business.map((c) => c.lastSyncAt).filter((v): v is string => v !== null)
        const oldest = lastSyncs.length ? lastSyncs.reduce((a, b) => (a < b ? a : b)) : null
        const syncing = business.filter(
          (c) => c.syncState === 'queued' || c.syncState === 'syncing',
        )
        return (
          <div className="page">
            <PageHeader title={t('nav.overview')}>
              <span className="aera-muted" data-testid="freshness">
                {oldest
                  ? t('overview.freshness', { ago: formatAgo(oldest, now, t) ?? '' })
                  : t('unavailable.AWAITING_FIRST_SYNC')}
              </span>
            </PageHeader>
            {syncing.length > 0 && (
              <div className="sync-banner">
                <SyncStateBadge state={syncing[0]!.syncState} />{' '}
                {t('overview.syncing', { names: syncing.map((c) => c.displayName).join(', ') })}
              </div>
            )}
            {d.summary.length > 0 && (
              <>
                <div className="metric-grid" data-testid="summary">
                  {d.summary.map((m) => (
                    <MetricCard
                      key={m.key}
                      metric={m}
                      currency={d.workspace.baseCurrency}
                      compact
                    />
                  ))}
                </div>
                <p className="aera-muted note">{t('revenue.separationNote')}</p>
              </>
            )}
            {d.summary.length === 0 && (
              <div className="kpi-grid">
                {d.kpis.map((kpi) => (
                  <MetricCard key={kpi.key} metric={kpi} currency={d.workspace.baseCurrency} />
                ))}
              </div>
            )}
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
            {d.topSources.length > 0 && (
              <Card
                title={t('sources.title')}
                actions={<Link to="/sources">{t('insights.open')} →</Link>}
              >
                <SourcesTable rows={d.topSources} currency={d.workspace.baseCurrency} />
              </Card>
            )}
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
