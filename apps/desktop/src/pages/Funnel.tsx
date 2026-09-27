import { Card, FunnelBars, MetricCard, TrustBadge, formatRatio, useI18n } from '@aera/ui'
import { useConnections, useFunnel } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader, QueryView } from './common'

const PRIMARY_FUNNEL_METRICS = new Set([
  'sessions',
  'new_intents',
  'committed_outcomes',
  'completed_outcomes',
])

export function FunnelPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const query = useFunnel()
  const connections = useConnections()
  return (
    <QueryView query={query}>
      {(d) => {
        const primaryMetrics = d.metrics.filter((m) => PRIMARY_FUNNEL_METRICS.has(m.key))
        const secondaryMetrics = d.metrics.filter((m) => !PRIMARY_FUNNEL_METRICS.has(m.key))
        const leakage = d.stages
          .map((stage, index) => {
            const previous = index > 0 ? d.stages[index - 1] : undefined
            if (!previous || stage.conversionFromPrevious === null) return null
            return {
              previous,
              stage,
              loss: 1 - stage.conversionFromPrevious,
            }
          })
          .filter((item): item is NonNullable<typeof item> => item !== null)
          .sort((a, b) => b.loss - a.loss)[0]

        return (
          <div className="page funnel-page">
            <PageHeader title={t('nav.funnel')} />
            <Card title={t('funnel.title')} className="funnel-overview-card">
              <FunnelBars stages={d.stages} />
            </Card>

            {leakage && (
              <section className="funnel-leakage">
                <div>
                  <span>{t('funnel.biggestLeak')}</span>
                  <strong>
                    {t(`funnel.${leakage.previous.key}`)} → {t(`funnel.${leakage.stage.key}`)}
                  </strong>
                  <p>
                    {t('funnel.biggestLeakBody', {
                      percent: formatRatio(leakage.loss, locale),
                    })}
                  </p>
                </div>
                <TrustBadge trust={leakage.stage.trust} />
              </section>
            )}

            <div className="funnel-primary-grid">
              {primaryMetrics.map((m) => (
                <MetricCard
                  key={m.key}
                  metric={m}
                  currency={workspace.baseCurrency}
                  connections={connections.data?.connections}
                  compact
                />
              ))}
            </div>
            <div className="funnel-secondary-grid">
              {secondaryMetrics.map((m) => (
                <MetricCard
                  key={m.key}
                  metric={m}
                  currency={workspace.baseCurrency}
                  connections={connections.data?.connections}
                  compact
                />
              ))}
            </div>
          </div>
        )
      }}
    </QueryView>
  )
}
