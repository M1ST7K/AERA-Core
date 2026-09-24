import { Card, EmptyState, formatCount, formatMoneyMinor, formatRatio, useI18n } from '@aera/ui'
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

export function InsightsPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useInsights()
  return (
    <QueryView query={query}>
      {(d) => (
        <div className="page">
          <PageHeader title={t('insights.title')} />
          {d.insights.length === 0 && (
            <Card>
              <EmptyState title={t('insights.empty')} />
            </Card>
          )}
          {d.insights.map((insight) => (
            <Card key={insight.id}>
              <InsightItem insight={insight} />
              <table className="aera-table evidence">
                <thead>
                  <tr>
                    <th>{t('insights.evidence')}</th>
                    <th className="num">{t('insights.current')}</th>
                    <th className="num">{t('insights.previous')}</th>
                  </tr>
                </thead>
                <tbody>
                  {insight.evidence.map((e, i) => (
                    <tr key={`${e.metricKey}-${i}`}>
                      <td>{t(`metric.${e.metricKey}`)}</td>
                      <td className="num">
                        <EvidenceValue
                          unit={e.unit}
                          value={e.current}
                          currency={workspace.baseCurrency}
                        />
                      </td>
                      <td className="num">
                        <EvidenceValue
                          unit={e.unit}
                          value={e.comparison}
                          currency={workspace.baseCurrency}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          ))}
        </div>
      )}
    </QueryView>
  )
}
