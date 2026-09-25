import { ApiError } from '@aera/api-client'
import type { InsightDto, SourceRowDto, SyncUiState } from '@aera/contracts'
import {
  Card,
  EmptyState,
  SeverityBadge,
  Spinner,
  TrustBadge,
  channelLabel,
  formatMoneyMinor,
  formatRatio,
  useI18n,
} from '@aera/ui'
import { Link } from '@tanstack/react-router'
import type { UseQueryResult } from '@tanstack/react-query'
import type { ReactNode } from 'react'

export function QueryView<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>
  children: (data: T) => ReactNode
}) {
  const { t } = useI18n()
  if (query.isPending) return <Spinner label={t('app.loading')} />
  if (query.isError) {
    const key = query.error instanceof ApiError ? query.error.messageKey : 'errors.generic'
    return (
      <Card>
        <EmptyState
          title={t(key)}
          action={
            <button type="button" className="aera-button" onClick={() => void query.refetch()}>
              {t('app.retry')}
            </button>
          }
        />
      </Card>
    )
  }
  return <>{children(query.data)}</>
}

export function SyncStateBadge({ state }: { state: SyncUiState }) {
  const { t } = useI18n()
  return (
    <span className={`sync-state sync-state--${state}`} data-testid={`sync-state-${state}`}>
      {t(`sync.${state}`)}
    </span>
  )
}

export function PageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="page-header">
      <h1>{title}</h1>
      {children}
    </div>
  )
}

export const INSIGHT_VIEW_PATH: Record<InsightDto['nextView'], string> = {
  funnel: '/funnel',
  sources: '/sources',
  revenue: '/revenue',
  'data-quality': '/data-quality',
  integrations: '/integrations',
}

export function InsightItem({
  insight,
  showLink = true,
}: {
  insight: InsightDto
  showLink?: boolean
}) {
  const { t } = useI18n()
  return (
    <div className="insight" data-testid={`insight-${insight.type}`}>
      <div className="insight__head">
        <SeverityBadge severity={insight.severity} />
        <TrustBadge trust={insight.trust} />
      </div>
      <div className="insight__title">{t(insight.titleKey, insight.params)}</div>
      {showLink && (
        <Link to={INSIGHT_VIEW_PATH[insight.nextView]} className="insight__link">
          {t('insights.open')} →
        </Link>
      )}
    </div>
  )
}

export function SourcesTable({ rows, currency }: { rows: SourceRowDto[]; currency: string }) {
  const { t, locale } = useI18n()
  return (
    <table className="aera-table">
      <thead>
        <tr>
          <th>{t('sources.channel')}</th>
          <th className="num">{t('sources.sessions')}</th>
          <th className="num">{t('sources.intents')}</th>
          <th className="num">{t('sources.completed')}</th>
          <th className="num">{t('sources.conversion')}</th>
          <th className="num">{t('sources.revenue')}</th>
          <th className="num">{t('sources.revenuePerCompleted')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.channel} className={row.attributed ? undefined : 'is-muted'}>
            <td>{channelLabel(row.channel, t)}</td>
            <td className="num">{row.sessions ?? '—'}</td>
            <td className="num">{row.intents}</td>
            <td className="num">{row.completed}</td>
            <td className="num">{formatRatio(row.leadToCompletedRate, locale)}</td>
            <td className="num">{formatMoneyMinor(row.verifiedRevenue, currency, locale)}</td>
            <td className="num">{formatMoneyMinor(row.revenuePerCompleted, currency, locale)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
