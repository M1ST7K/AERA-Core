import type { DashboardDto, DashboardWidgetLayoutDto, MetricDto, RevenueDto } from '@aera/contracts'
import {
  Card,
  ChartTooltip,
  EmptyState,
  MetricCard,
  SeverityBadge,
  StatusPill,
  formatAgo,
  formatChange,
  formatCount,
  formatMetricValue,
  formatMoneyMinor,
  formatRatio,
  useI18n,
} from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { Component, useState, type ErrorInfo, type ReactNode } from 'react'
import { INSIGHT_VIEW_PATH, InsightItem } from '../../pages/common'
import { AeraFlowField } from '../../visual/AeraFlowField'
import { widgetPresentation } from './layout'

type WidgetProps = {
  dashboard: DashboardDto
  revenue: RevenueDto | undefined
  widget: DashboardWidgetLayoutDto
  presentation?: 'compact' | 'regular' | 'expanded'
}

function PulseChart({
  data,
  currency,
  compact,
}: {
  data: Array<{ date: string; verifiedPaid: number }>
  currency: string
  compact: boolean
}) {
  const { t, locale } = useI18n()
  const [hovered, setHovered] = useState<number | null>(null)
  if (data.length < 2) return <div className="overview-pulse-empty" />

  const values = data.map((point) => point.verifiedPaid)
  const max = Math.max(...values, 1)
  const min = Math.min(...values, 0)
  const span = Math.max(1, max - min)
  const coords = data.map((point, index) => ({
    point,
    x: 8 + (index / Math.max(1, data.length - 1)) * 88,
    y: 82 - ((point.verifiedPaid - min) / span) * 62,
  }))
  const points = coords.map(({ x, y }) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' ')
  const area = `8,86 ${points} 96,86`
  const dateLabel = (value: string) =>
    new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(
      new Date(`${value}T00:00:00`),
    )
  const active = hovered === null ? null : coords[hovered]

  return (
    <div className="overview-pulse-chart-wrap">
      {!compact && (
        <>
          <span className="overview-pulse-axis overview-pulse-axis--max">
            {formatMoneyMinor(max, currency, locale)}
          </span>
          <span className="overview-pulse-axis overview-pulse-axis--min">
            {formatMoneyMinor(min, currency, locale)}
          </span>
        </>
      )}
      <svg
        className="overview-pulse-chart"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
        role="img"
        aria-label={t('overview.businessPulse')}
      >
        <defs>
          <linearGradient id="pulseFillWidget" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.16" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <polygon points={area} fill="url(#pulseFillWidget)" />
        <polyline
          points={points}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          vectorEffect="non-scaling-stroke"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      {coords.map(({ point, x, y }, index) => (
        <button
          key={point.date}
          type="button"
          className="overview-pulse-hit"
          style={{ left: `${x}%`, top: `${y}%` }}
          aria-label={`${dateLabel(point.date)}: ${formatMoneyMinor(point.verifiedPaid, currency, locale)}`}
          onMouseEnter={() => setHovered(index)}
          onMouseLeave={() => setHovered(null)}
          onFocus={() => setHovered(index)}
          onBlur={() => setHovered(null)}
        />
      ))}
      {active && !compact && (
        <ChartTooltip
          className="overview-chart-tooltip"
          value={formatMoneyMinor(active.point.verifiedPaid, currency, locale)}
          label={dateLabel(active.point.date)}
          style={{ left: `${active.x}%`, top: `${active.y}%` }}
          role="status"
        />
      )}
      {!compact && (
        <div className="overview-pulse-dates" aria-hidden="true">
          <span>{dateLabel(data[0]!.date)}</span>
          <span>{dateLabel(data[data.length - 1]!.date)}</span>
        </div>
      )}
    </div>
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

function uniqueMetrics(dashboard: DashboardDto): MetricDto[] {
  const map = new Map<string, MetricDto>()
  for (const metric of [...dashboard.kpis, ...dashboard.summary]) {
    if (!map.has(metric.key)) map.set(metric.key, metric)
  }
  return [...map.values()]
}

function KpiWidget({ dashboard, widget }: WidgetProps) {
  const requested = Array.isArray(widget.config['metricKeys'])
    ? widget.config['metricKeys'].filter((key): key is string => typeof key === 'string')
    : []
  const available = uniqueMetrics(dashboard)
  const chosen = requested
    .map((key) => available.find((metric) => metric.key === key))
    .filter((metric): metric is MetricDto => Boolean(metric))
  const summary = chosen.length >= 2 ? chosen : available.slice(0, 4)
  return (
    <section className="overview-kpi-strip overview-widget-surface" data-testid="summary">
      {summary.map((metric) => (
        <MetricCard
          key={metric.key}
          metric={metric}
          currency={dashboard.workspace.baseCurrency}
          connections={dashboard.connections}
          compact
        />
      ))}
    </section>
  )
}

function BusinessPulseWidget({ dashboard, revenue, widget, presentation }: WidgetProps) {
  const { t } = useI18n()
  const mode = presentation ?? widgetPresentation(widget)
  const pulseMetric =
    dashboard.summary.find((m) => m.key === 'verified_paid_revenue') ??
    dashboard.summary.find((m) => m.unit === 'money') ??
    dashboard.kpis[0]
  return (
    <Card className={`overview-pulse-card overview-widget-surface widget-mode--${mode}`}>
      <div className="overview-panel-head">
        <div>
          <span className="overview-eyebrow">{t('overview.businessPulse')}</span>
          {pulseMetric && (
            <MetricHeadline metric={pulseMetric} currency={dashboard.workspace.baseCurrency} />
          )}
        </div>
        <Link to="/revenue" className="overview-inline-link">
          {t('insights.open')} →
        </Link>
      </div>
      <div className="overview-pulse-visual">
        <PulseChart
          data={revenue?.daily ?? []}
          currency={dashboard.workspace.baseCurrency}
          compact={mode === 'compact'}
        />
      </div>
    </Card>
  )
}

function ActionRequiredWidget({ dashboard, widget, presentation }: WidgetProps) {
  const { t } = useI18n()
  const mode = presentation ?? widgetPresentation(widget)
  const maxRows = mode === 'compact' ? 2 : mode === 'expanded' ? 4 : 3
  const items = dashboard.insights.slice(0, maxRows)
  return (
    <Card className={`overview-action-card overview-widget-surface widget-mode--${mode}`}>
      <div className="overview-panel-head">
        <h2>{t('overview.actionRequired')}</h2>
        <span className="overview-count-badge">{dashboard.insights.length}</span>
      </div>
      {items.length === 0 ? (
        <EmptyState title={t('insights.empty')} />
      ) : (
        <div className="overview-action-list">
          {items.map((insight) => (
            <InsightItem key={insight.id} insight={insight} />
          ))}
        </div>
      )}
    </Card>
  )
}

function IntelligenceWidget({ dashboard, widget, presentation }: WidgetProps) {
  const { t, locale } = useI18n()
  const mode = presentation ?? widgetPresentation(widget)
  const insight = dashboard.insights[0]
  const signal = insight?.evidence.find((item) => item.current !== null && item.unit !== 'text')
  const signalValue = signal
    ? signal.unit === 'money'
      ? formatMoneyMinor(signal.current, dashboard.workspace.baseCurrency, locale)
      : signal.unit === 'ratio'
        ? formatRatio(signal.current, locale)
        : formatCount(signal.current, locale)
    : null

  return (
    <Card
      variant="intelligence"
      className={`overview-ai-card overview-widget-surface widget-mode--${mode}`}
    >
      <AeraFlowField className="overview-ai-card__flow" variant="intelligence" />
      <div className="overview-ai-card__mark" aria-hidden="true">
        ✦
      </div>
      <div className="overview-ai-card__copy">
        <span className="overview-eyebrow">{t('overview.intelligence')}</span>
        {insight ? (
          <InsightItem insight={insight} showLink={false} />
        ) : (
          <p>{t('insights.empty')}</p>
        )}
      </div>
      {insight && (
        <div className="overview-ai-card__signal">
          {signalValue && signal && (
            <div className="overview-ai-card__impact">
              <strong>{signalValue}</strong>
              <span>{t(`metric.${signal.metricKey}`)}</span>
            </div>
          )}
          <Link
            to={INSIGHT_VIEW_PATH[insight.nextView]}
            className="aera-button overview-ai-card__cta"
          >
            {t('insights.open')} →
          </Link>
        </div>
      )}
    </Card>
  )
}

function ConnectionHealthWidget({ dashboard, widget, presentation }: WidgetProps) {
  const { t } = useI18n()
  const mode = presentation ?? widgetPresentation(widget)
  const now = new Date(dashboard.generatedAt)
  const configured =
    typeof widget.config['maxRows'] === 'number' ? Math.round(widget.config['maxRows']) : 5
  const maxRows = Math.min(configured, mode === 'compact' ? 3 : mode === 'expanded' ? 8 : 5)
  return (
    <Card className={`overview-health-card overview-widget-surface widget-mode--${mode}`}>
      <div className="overview-panel-head">
        <h2>{t('overview.sourceHealth')}</h2>
        <Link to="/integrations" className="overview-inline-link">
          {t('insights.open')} →
        </Link>
      </div>
      <div className="overview-health-list">
        {dashboard.connections.slice(0, maxRows).map((connection) => (
          <div className="overview-health-row" key={connection.id}>
            <span className="overview-health-row__name">{connection.displayName}</span>
            <small>{formatAgo(connection.lastSyncAt, now, t) ?? t('integrations.never')}</small>
            <StatusPill status={connection.status} stale={connection.stale} />
          </div>
        ))}
      </div>
    </Card>
  )
}

function RecentActivityWidget({ dashboard, widget, presentation }: WidgetProps) {
  const { t } = useI18n()
  const mode = presentation ?? widgetPresentation(widget)
  const now = new Date(dashboard.generatedAt)
  const configured =
    typeof widget.config['maxRows'] === 'number' ? Math.round(widget.config['maxRows']) : 5
  const maxRows = Math.min(configured, mode === 'compact' ? 3 : mode === 'expanded' ? 8 : 5)
  const activity = [...dashboard.connections]
    .filter((connection) => connection.lastSyncAt)
    .sort((a, b) => (b.lastSyncAt ?? '').localeCompare(a.lastSyncAt ?? ''))
    .slice(0, maxRows)
  return (
    <Card className={`overview-activity-card overview-widget-surface widget-mode--${mode}`}>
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
  )
}

function PerformanceWidget({ dashboard, widget, presentation }: WidgetProps) {
  const { t } = useI18n()
  const mode = presentation ?? widgetPresentation(widget)
  const rows = mode === 'compact' ? 3 : mode === 'expanded' ? 5 : 4
  return (
    <Card className={`overview-mini-card overview-widget-surface widget-mode--${mode}`}>
      <div className="overview-panel-head">
        <h2>{t('overview.performance')}</h2>
        <Link to="/funnel" className="overview-inline-link">
          {t('insights.open')} →
        </Link>
      </div>
      <div className="overview-funnel-mini">
        {dashboard.funnel.slice(0, rows).map((stage) => (
          <div key={stage.key}>
            <span>{t(`funnel.${stage.key}`)}</span>
            <strong>{stage.value ?? '—'}</strong>
          </div>
        ))}
      </div>
    </Card>
  )
}

function DataQualityWidget({ dashboard, widget, presentation }: WidgetProps) {
  const { t } = useI18n()
  const mode = presentation ?? widgetPresentation(widget)
  const severities = (
    mode === 'compact'
      ? ['critical', 'high', 'medium']
      : ['critical', 'high', 'medium', 'low', 'info']
  ) as Array<'critical' | 'high' | 'medium' | 'low' | 'info'>
  return (
    <Card
      className={`overview-mini-card overview-quality-card overview-widget-surface widget-mode--${mode}`}
    >
      <div className="overview-panel-head">
        <h2>{t('nav.dataQuality')}</h2>
        <Link to="/data-quality" className="overview-inline-link">
          {t('insights.open')} →
        </Link>
      </div>
      <div className="overview-severity-list">
        {severities.map((severity) => {
          const count = dashboard.dataQuality.bySeverity[severity]
          if (!count) return null
          return (
            <div key={severity}>
              <SeverityBadge severity={severity} />
              <strong>{count}</strong>
            </div>
          )
        })}
        {dashboard.dataQuality.openIssues === 0 && <span>{t('dq.empty')}</span>}
      </div>
    </Card>
  )
}

export function OverviewWidgetContent(props: WidgetProps) {
  switch (props.widget.type) {
    case 'kpi_strip':
      return <KpiWidget {...props} />
    case 'business_pulse':
      return <BusinessPulseWidget {...props} />
    case 'action_required':
      return <ActionRequiredWidget {...props} />
    case 'aera_intelligence':
      return <IntelligenceWidget {...props} />
    case 'connection_health':
      return <ConnectionHealthWidget {...props} />
    case 'recent_activity':
      return <RecentActivityWidget {...props} />
    case 'performance':
      return <PerformanceWidget {...props} />
    case 'data_quality':
      return <DataQualityWidget {...props} />
  }
}

type BoundaryProps = {
  errorTitle: string
  retryLabel: string
  children: ReactNode
}
type BoundaryState = { failed: boolean }

export class WidgetErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failed: false }

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Local isolation is intentional; global logging can attach here without business payloads.
  }

  override render() {
    if (this.state.failed) {
      return (
        <Card className="overview-widget-error">
          <strong>{this.props.errorTitle}</strong>
          <button
            type="button"
            className="aera-button aera-button--secondary"
            onClick={() => this.setState({ failed: false })}
          >
            {this.props.retryLabel}
          </button>
        </Card>
      )
    }
    return this.props.children
  }
}
