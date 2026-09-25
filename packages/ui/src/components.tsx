import type { ConnectionDto, FunnelStageDto, MetricDto } from '@aera/contracts'
import type { ReactNode } from 'react'
import { formatAgo, formatChange, formatMetricValue, formatRatio } from './format'
import { useI18n } from './i18n/context'

type Trust = MetricDto['trust']

const cx = (...names: Array<string | false | null | undefined>) => names.filter(Boolean).join(' ')

export function TrustBadge({ trust }: { trust: Trust }) {
  const { t } = useI18n()
  return (
    <span
      className={cx('aera-trust', `aera-trust--${trust.toLowerCase()}`)}
      title={t(`trust.hint.${trust}`)}
    >
      {t(`trust.${trust}`)}
    </span>
  )
}

/** Metrics where an increase is bad; used to color the change indicator. */
const INVERSE_METRICS = new Set([
  'cancellation_rate',
  'cancelled_outcomes',
  'lost_outcomes',
  'refunded_revenue',
])

export function MetricCard({
  metric,
  currency,
  compact = false,
}: {
  metric: MetricDto
  currency: string
  compact?: boolean
}) {
  const { t, locale } = useI18n()
  const change = formatChange(metric.change, locale)
  const good =
    metric.change === null
      ? null
      : INVERSE_METRICS.has(metric.key)
        ? metric.change < 0
        : metric.change > 0
  const hintKey = `metric.hint.${metric.key}`
  const hint = t(hintKey)
  return (
    <div
      className={cx('aera-metric', compact && 'aera-metric--compact')}
      data-testid={`metric-${metric.key}`}
    >
      <div className="aera-metric__head">
        <span className="aera-metric__label" title={hint === hintKey ? undefined : hint}>
          {t(`metric.${metric.key}`)}
        </span>
        <TrustBadge trust={metric.trust} />
      </div>
      <div
        className={cx('aera-metric__value', metric.value === null && 'aera-metric__value--unknown')}
      >
        {formatMetricValue(metric, currency, locale)}
      </div>
      <div className="aera-metric__foot">
        {metric.value === null && metric.unavailableReason ? (
          <span className="aera-muted">{t(`unavailable.${metric.unavailableReason}`)}</span>
        ) : change ? (
          <span
            className={cx(
              'aera-change',
              good === true && 'aera-change--good',
              good === false && 'aera-change--bad',
            )}
          >
            {change}
          </span>
        ) : (
          <span className="aera-muted">{t('value.noComparison')}</span>
        )}
        {metric.coverage !== undefined && metric.key !== 'revenue_attribution_coverage' && (
          <span className="aera-muted">· {formatRatio(metric.coverage, locale, 0)}</span>
        )}
      </div>
    </div>
  )
}

export function StatusPill({
  status,
  stale,
}: {
  status: ConnectionDto['status']
  stale?: boolean
}) {
  const { t } = useI18n()
  const effective = stale && status === 'healthy' ? 'stale' : status
  return (
    <span className={cx('aera-status', `aera-status--${effective}`)}>
      {t(`status.${effective}`)}
    </span>
  )
}

export function Card({
  title,
  actions,
  children,
  className,
}: {
  title?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={cx('aera-card', className)}>
      {(title || actions) && (
        <header className="aera-card__head">
          {title && <h2 className="aera-card__title">{title}</h2>}
          {actions && <div className="aera-card__actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  )
}

export function EmptyState({
  title,
  body,
  action,
}: {
  title: string
  body?: string
  action?: ReactNode
}) {
  return (
    <div className="aera-empty">
      <div className="aera-empty__title">{title}</div>
      {body && <p className="aera-empty__body">{body}</p>}
      {action}
    </div>
  )
}

export function SeverityBadge({ severity }: { severity: string }) {
  const { t } = useI18n()
  return (
    <span className={cx('aera-severity', `aera-severity--${severity}`)}>
      {t(`severity.${severity}`)}
    </span>
  )
}

export function DemoBanner() {
  const { t } = useI18n()
  return (
    <div className="aera-demo-banner" role="note">
      {t('app.demoBanner')}
    </div>
  )
}

export function ConnectionCard({
  connection,
  now,
  onSync,
  syncing,
}: {
  connection: ConnectionDto
  now: Date
  onSync?: () => void
  syncing?: boolean
}) {
  const { t } = useI18n()
  const caps = (Object.entries(connection.capabilities) as Array<[string, unknown]>)
    .filter(([key, v]) => v === true && t(`capability.${key}`) !== `capability.${key}`)
    .map(([key]) => t(`capability.${key}`))
  const authError = connection.lastErrorCode?.startsWith('AUTH_')
    ? t(`sync.error.${connection.lastErrorCode}`)
    : null
  return (
    <div className="aera-connection" data-testid={`connection-${connection.id}`}>
      <div className="aera-connection__head">
        <div>
          <div className="aera-connection__name">{connection.displayName}</div>
          <div className="aera-muted">{connection.accountDescriptor}</div>
        </div>
        <StatusPill status={connection.status} stale={connection.stale} />
      </div>
      <dl className="aera-connection__facts">
        <div>
          <dt>{t('integrations.type')}</dt>
          <dd>{t(`integrations.type.${connection.kind}`)}</dd>
        </div>
        <div>
          <dt>{t('integrations.lastSyncLabel')}</dt>
          <dd>{formatAgo(connection.lastSyncAt, now, t) ?? t('integrations.never')}</dd>
        </div>
        <div>
          <dt>{t('integrations.recordsLabel')}</dt>
          <dd>{connection.recordCount.toLocaleString('ru-RU')}</dd>
        </div>
        <div>
          <dt>{t('integrations.syncState')}</dt>
          <dd>{t(`sync.${connection.syncState}`)}</dd>
        </div>
        <div>
          <dt>{t('integrations.errors')}</dt>
          <dd className={connection.errorCount > 0 ? 'is-danger' : undefined}>
            {connection.errorCount || '—'}
          </dd>
        </div>
        <div>
          <dt>{t('integrations.auth')}</dt>
          <dd className={authError ? 'is-danger' : undefined}>
            {authError ?? t('integrations.auth.ok')}
          </dd>
        </div>
      </dl>
      {caps.length > 0 && (
        <div className="aera-connection__caps">
          <span className="aera-muted">{t('integrations.capabilities')}:</span> {caps.join(', ')}
        </div>
      )}
      {onSync && (
        <button
          type="button"
          className="aera-button aera-button--secondary"
          onClick={onSync}
          disabled={syncing}
        >
          {syncing ? t('integrations.syncing') : t('integrations.syncNow')}
        </button>
      )}
    </div>
  )
}

export function FunnelBars({ stages }: { stages: FunnelStageDto[] }) {
  const { t, locale } = useI18n()
  const max = Math.max(1, ...stages.map((s) => s.value ?? 0))
  return (
    <div className="aera-funnel">
      {stages.map((stage) => (
        <div className="aera-funnel__row" key={stage.key}>
          <div className="aera-funnel__label">{t(`funnel.${stage.key}`)}</div>
          <div className="aera-funnel__track">
            {stage.value !== null && (
              <div
                className="aera-funnel__bar"
                style={{ width: `${Math.max(2, (stage.value / max) * 100)}%` }}
              />
            )}
          </div>
          <div className="aera-funnel__value">
            {stage.value === null ? '—' : new Intl.NumberFormat(locale).format(stage.value)}
          </div>
          <div className="aera-funnel__conv aera-muted">
            {stage.conversionFromPrevious !== null
              ? t('funnel.conversion', {
                  percent: formatRatio(stage.conversionFromPrevious, locale),
                })
              : ''}
          </div>
          <TrustBadge trust={stage.trust} />
        </div>
      ))}
    </div>
  )
}

export function BarChart({
  data,
  format,
  height = 160,
}: {
  data: Array<{ label: string; value: number }>
  format: (v: number) => string
  height?: number
}) {
  const max = Math.max(1, ...data.map((d) => d.value))
  const barWidth = 100 / Math.max(1, data.length)
  return (
    <svg
      className="aera-chart"
      viewBox={`0 0 100 ${height}`}
      preserveAspectRatio="none"
      role="img"
      style={{ height }}
    >
      {data.map((d, i) => {
        const h = (d.value / max) * (height - 4)
        return (
          <rect
            key={d.label}
            x={i * barWidth + barWidth * 0.15}
            width={barWidth * 0.7}
            y={height - h}
            height={h}
            rx={0.6}
            className="aera-chart__bar"
          >
            <title>{`${d.label}: ${format(d.value)}`}</title>
          </rect>
        )
      })}
    </svg>
  )
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div className="aera-spinner" role="status">
      <span className="aera-spinner__dot" />
      {label}
    </div>
  )
}
