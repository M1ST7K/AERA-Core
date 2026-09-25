import {
  Card,
  EmptyState,
  MetricCard,
  SeverityBadge,
  StatusPill,
  formatAgo,
  formatChange,
  formatMetricValue,
  useI18n,
} from '@aera/ui'
import type { MetricDto } from '@aera/contracts'
import { Link } from '@tanstack/react-router'
import { useDashboard, useRevenue } from '../queries'
import { useWorkspace } from '../state'
import { InsightItem, QueryView, SyncStateBadge } from './common'

function PulseChart({ values }: { values: number[] }) {
  if (values.length < 2) return <div className="overview-pulse-empty" />
  const max = Math.max(...values, 1)
  const min = Math.min(...values, 0)
  const span = Math.max(1, max - min)
  const points = values
    .map((value, index) => {
      const x = (index / Math.max(1, values.length - 1)) * 100
      const y = 88 - ((value - min) / span) * 68
      return `${x.toFixed(2)},${y.toFixed(2)}`
    })
    .join(' ')
  const area = `0,96 ${points} 100,96`
  return (
    <svg className="overview-pulse-chart" viewBox="0 0 100 100" preserveAspectRatio="none">
      <defs>
        <linearGradient id="pulseFill" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.2" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={area} fill="url(#pulseFill)" />
      <polyline points={points} fill="none" stroke="currentColor" strokeWidth="1.8" />
    </svg>
  )
}

function MetricHeadline({ metric, currency }: { metric: MetricDto; currency: string }) {
  const { t, locale } = useI18n()
  const change = formatChange(metric.change, locale)
  const positive = metric.change !== null && metric.change > 0
  return (
    <div className="overview-headline-metric">
      <span>{t(`metric.${metric.key}`)}</span>
      <strong>{formatMetricValue(metric, currency, locale)}</strong>
      {change && <em className={positive ? 'is-positive' : 'is-negative'}>{change}</em>}
    </div>
  )
}
export function OverviewPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useDashboard()
  const revenue = useRevenue()

  return (
    <QueryView query={query}>
      {(d) => {
        const now = new Date(d.generatedAt)
        const business = d.connections.filter((c) => c.kind === 'business')
        if (business.length === 0 && !d.workspace.isDemo) {
          return (
            <div className="page overview-page">
              <div className="overview-welcome">
                <div>
                  <h1>{t('overview.welcome')}</h1>
                  <p>{t('overview.welcomeEmpty')}</p>
                </div>
              </div>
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
        const newest = lastSyncs.length ? lastSyncs.reduce((a, b) => (a > b ? a : b)) : null
        const syncing = business.filter(
          (c) => c.syncState === 'queued' || c.syncState === 'syncing',
        )
        const summary = d.kpis.length ? d.kpis.slice(0, 4) : d.summary.slice(0, 4)
        const pulseMetric =
          d.summary.find((m) => m.key === 'verified_paid_revenue') ??
          d.summary.find((m) => m.unit === 'money') ??
          d.kpis[0]
        const dailyValues = revenue.data?.daily.map((point) => point.verifiedPaid) ?? []
        const actionItems = d.insights.slice(0, 3)
        const healthyCount = d.connections.filter((c) => c.status === 'healthy' && !c.stale).length
        const activity = [...d.connections]
          .filter((c) => c.lastSyncAt)
          .sort((a, b) => (b.lastSyncAt ?? '').localeCompare(a.lastSyncAt ?? ''))
          .slice(0, 5)

        return (
          <div className="page overview-page">
            <div className="overview-welcome">
              <div>
                <h1>{t('overview.welcome')}</h1>
                <p>{t('overview.welcomeBody', { workspace: d.workspace.name })}</p>
              </div>
              <div className="overview-sync-summary">
                <span className={healthyCount === d.connections.length ? 'is-good' : 'is-warn'} />
                <div>
                  <strong>
                    {t('overview.systems', { healthy: healthyCount, total: d.connections.length })}
                  </strong>
                  <small>
                    {newest
                      ? t('overview.updatedShort', { ago: formatAgo(newest, now, t) ?? '' })
                      : t('unavailable.AWAITING_FIRST_SYNC')}
                  </small>
                </div>
              </div>
            </div>
            {syncing.length > 0 && (
              <div className="sync-banner">
                <SyncStateBadge state={syncing[0]!.syncState} />
                {t('overview.syncing', { names: syncing.map((c) => c.displayName).join(', ') })}
              </div>
            )}

            {summary.length > 0 && (
              <section className="overview-kpi-strip" data-testid="summary">
                {summary.map((metric) => (
                  <MetricCard
                    key={metric.key}
                    metric={metric}
                    currency={d.workspace.baseCurrency}
                    compact
                  />
                ))}
              </section>
            )}

            <div className="overview-primary-grid">
              <Card className="overview-pulse-card">
                <div className="overview-panel-head">
                  <div>
                    <span className="overview-eyebrow">{t('overview.businessPulse')}</span>
                    {pulseMetric && (
                      <MetricHeadline metric={pulseMetric} currency={d.workspace.baseCurrency} />
                    )}
                  </div>
                  <Link to="/revenue" className="overview-inline-link">
                    {t('insights.open')} →
                  </Link>
                </div>
                <div className="overview-pulse-visual">
                  <PulseChart values={dailyValues} />
                </div>
              </Card>

              <Card className="overview-action-card">
                <div className="overview-panel-head">
                  <h2>{t('overview.actionRequired')}</h2>
                  <span className="overview-count-badge">{d.dataQuality.openIssues}</span>
                </div>
                {actionItems.length === 0 ? (
                  <EmptyState title={t('insights.empty')} />
                ) : (
                  <div className="overview-action-list">
                    {actionItems.map((insight) => (
                      <InsightItem key={insight.id} insight={insight} />
                    ))}
                  </div>
                )}
              </Card>
            </div>

            <div className="overview-secondary-grid">
              <Card className="overview-ai-card">
                <div className="overview-ai-card__mark">✦</div>
                <div className="overview-ai-card__copy">
                  <span className="overview-eyebrow">{t('overview.intelligence')}</span>
                  {d.insights[0] ? (
                    <InsightItem insight={d.insights[0]} />
                  ) : (
                    <p>{t('insights.empty')}</p>
                  )}
                </div>
              </Card>
              <Card className="overview-health-card">
                <div className="overview-panel-head">
                  <h2>{t('overview.sourceHealth')}</h2>
                  <Link to="/integrations" className="overview-inline-link">
                    {t('insights.open')} →
                  </Link>
                </div>
                <div className="overview-health-list">
                  {d.connections.slice(0, 5).map((connection) => (
                    <div className="overview-health-row" key={connection.id}>
                      <span className="overview-health-row__name">{connection.displayName}</span>
                      <small>
                        {formatAgo(connection.lastSyncAt, now, t) ?? t('integrations.never')}
                      </small>
                      <StatusPill status={connection.status} stale={connection.stale} />
                    </div>
                  ))}
                </div>
              </Card>
            </div>

            <div className="overview-bottom-grid">
              <Card className="overview-activity-card">
                <div className="overview-panel-head">
                  <h2>{t('overview.recentActivity')}</h2>
                  <Link to="/integrations" className="overview-inline-link">
                    {t('insights.open')} →
                  </Link>
                </div>
                <div className="overview-activity-list">
                  {activity.map((connection) => (
                    <div className="overview-activity-row" key={connection.id}>
                      <span className="overview-activity-icon" aria-hidden="true">
                        ↻
                      </span>
                      <div>
                        <strong>{connection.displayName}</strong>
                        <small>{t('overview.syncActivity')}</small>
                      </div>
                      <time>{formatAgo(connection.lastSyncAt, now, t) ?? '—'}</time>
                    </div>
                  ))}
                </div>
              </Card>

              <Card className="overview-mini-card">
                <div className="overview-panel-head">
                  <h2>{t('overview.performance')}</h2>
                  <Link to="/funnel" className="overview-inline-link">
                    {t('insights.open')} →
                  </Link>
                </div>
                <div className="overview-funnel-mini">
                  {d.funnel.slice(0, 4).map((stage) => (
                    <div key={stage.key}>
                      <span>{t(`funnel.${stage.key}`)}</span>
                      <strong>{stage.value ?? '—'}</strong>
                    </div>
                  ))}
                </div>
              </Card>

              <Card className="overview-mini-card overview-quality-card">
                <div className="overview-panel-head">
                  <h2>{t('nav.dataQuality')}</h2>
                  <Link to="/data-quality" className="overview-inline-link">
                    {t('insights.open')} →
                  </Link>
                </div>
                <div className="overview-severity-list">
                  {(['critical', 'high', 'medium', 'low'] as const).map((severity) => {
                    const count = d.dataQuality.bySeverity[severity]
                    if (!count) return null
                    return (
                      <div key={severity}>
                        <SeverityBadge severity={severity} />
                        <strong>{count}</strong>
                      </div>
                    )
                  })}
                  {d.dataQuality.openIssues === 0 && <span>{t('dq.empty')}</span>}
                </div>
              </Card>
            </div>
          </div>
        )
      }}
    </QueryView>
  )
}
