import {
  Card,
  EmptyState,
  channelLabel,
  formatCount,
  formatMoneyMinor,
  formatRatio,
  useI18n,
} from '@aera/ui'
import type { InsightDto } from '@aera/contracts'
import { useInsights } from '../queries'
import { useWorkspace } from '../state'
import { InsightItem, PageHeader, QueryView } from './common'

function EvidenceValue({
  unit,
  value,
  currency,
}: {
  unit: InsightDto['evidence'][number]['unit']
  value: number | null
  currency: string
}) {
  const { locale } = useI18n()
  if (unit === 'money') return <>{formatMoneyMinor(value, currency, locale)}</>
  if (unit === 'ratio') return <>{formatRatio(value, locale)}</>
  return <>{formatCount(value, locale)}</>
}

function AffectedSummary({ insight }: { insight: InsightDto }) {
  const { t } = useI18n()
  const channels = insight.affected
    .filter((item) => item.kind === 'channel')
    .map((item) => channelLabel(item.id, t))
  const metrics = insight.affected
    .filter((item) => item.kind === 'metric')
    .map((item) => t(`metric.${item.id}`))
  const connections = insight.affected.filter((item) => item.kind === 'connection').length

  if (channels.length === 0 && metrics.length === 0 && connections === 0) return null

  return (
    <div className="insight-affected">
      <span>{t('insights.affected')}</span>
      {metrics.map((metric) => (
        <em key={`metric-${metric}`}>{metric}</em>
      ))}
      {channels.map((channel) => (
        <em key={`channel-${channel}`}>{channel}</em>
      ))}
      {connections > 0 && <em>{t('insights.connectionsAffected', { count: connections })}</em>}
    </div>
  )
}

function InsightEvidence({ insight, currency }: { insight: InsightDto; currency: string }) {
  const { t } = useI18n()
  const evidence = insight.evidence.filter(
    (item) => item.current !== null || item.comparison !== null,
  )
  if (evidence.length === 0) return null
  return (
    <div className="insight-evidence-grid" aria-label={t('insights.evidence')}>
      {evidence.map((e, i) => (
        <div className="insight-evidence-item" key={`${e.metricKey}-${i}`}>
          <span>{t(`metric.${e.metricKey}`)}</span>
          <div className="insight-evidence-values">
            <strong>
              <EvidenceValue unit={e.unit} value={e.current} currency={currency} />
            </strong>
            <small>←</small>
            <span>
              <EvidenceValue unit={e.unit} value={e.comparison} currency={currency} />
            </span>
          </div>
        </div>
      ))}
    </div>
  )
}

export function InsightsPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useInsights()

  return (
    <QueryView query={query}>
      {(d) => {
        const [featured, ...rest] = d.insights
        return (
          <div className="page insights-page">
            <PageHeader title={t('insights.title')}>
              <span className="aera-muted">{t('insights.workspaceHint')}</span>
            </PageHeader>

            {!featured && (
              <Card>
                <EmptyState title={t('insights.empty')} />
              </Card>
            )}

            {featured && (
              <article
                className={`insight-workspace insight-workspace--featured insight-workspace--${featured.severity}`}
              >
                <span className="insight-workspace__eyebrow">{t('insights.featured')}</span>
                <InsightItem insight={featured} />
                <AffectedSummary insight={featured} />
                <InsightEvidence insight={featured} currency={workspace.baseCurrency} />
              </article>
            )}

            {rest.length > 0 && (
              <section className="insights-feed" aria-label={t('insights.findings')}>
                {rest.map((insight) => (
                  <article
                    className={`insight-workspace insight-workspace--${insight.severity}`}
                    key={insight.id}
                  >
                    <InsightItem insight={insight} />
                    <AffectedSummary insight={insight} />
                    <InsightEvidence insight={insight} currency={workspace.baseCurrency} />
                  </article>
                ))}
              </section>
            )}
          </div>
        )
      }}
    </QueryView>
  )
}
