import { BarChart, Card, EmptyState, MetricCard, formatMoneyMinor, useI18n } from '@aera/ui'
import { useConnections, useRevenue } from '../queries'
import { PageHeader, QueryView } from './common'

export function RevenuePage() {
  const { t, locale } = useI18n()
  const query = useRevenue()
  const connections = useConnections()
  const nameOf = (id: string) =>
    connections.data?.connections.find((c) => c.id === id)?.displayName ?? id
  return (
    <QueryView query={query}>
      {(d) => {
        const money = (v: number) => formatMoneyMinor(v, d.currency, locale)
        const day = (value: string) =>
          new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(
            new Date(`${value}T00:00:00`),
          )
        return (
          <div className="page">
            <PageHeader title={t('nav.revenue')} />
            <p className="aera-muted note">{t('revenue.separationNote')}</p>
            <div className="metric-grid">
              {d.metrics.map((m) => (
                <MetricCard key={m.key} metric={m} currency={d.currency} compact />
              ))}
            </div>
            <Card title={t('revenue.daily')}>
              {d.daily.length === 0 ? (
                <EmptyState title={t('unavailable.INSUFFICIENT_DATA')} />
              ) : (
                <div className="revenue-chart">
                  <BarChart
                    data={d.daily.map((p) => ({ label: p.date, value: p.verifiedPaid }))}
                    format={money}
                    height={176}
                  />
                  <div className="revenue-chart__range" aria-hidden="true">
                    <span>{day(d.daily[0]!.date)}</span>
                    <span>{day(d.daily[d.daily.length - 1]!.date)}</span>
                  </div>
                </div>
              )}
            </Card>
            <div className="grid-2">
              <Card title={t('revenue.byConnection')}>
                <table className="aera-table">
                  <tbody>
                    {d.byConnection.map((row) => (
                      <tr key={row.connectionId}>
                        <td>{nameOf(row.connectionId)}</td>
                        <td className="num">{money(row.verifiedPaid)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
              <Card title={t('revenue.byProduct')}>
                <table className="aera-table">
                  <tbody>
                    {d.byProduct.slice(0, 10).map((row) => (
                      <tr key={row.label}>
                        <td>{row.label}</td>
                        <td className="num">{money(row.verifiedPaid)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            </div>
            {d.conflicts.length > 0 && (
              <Card title={t('revenue.conflicts')}>
                <table className="aera-table">
                  <tbody>
                    {d.conflicts.map((c) => (
                      <tr key={c.concept}>
                        <td>{t(`conflict.${c.concept}`)}</td>
                        <td className="num">{c.count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Card>
            )}
          </div>
        )
      }}
    </QueryView>
  )
}
