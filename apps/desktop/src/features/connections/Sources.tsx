import { Card, MetricCard, channelLabel, formatRatio, useI18n } from '@aera/ui'
import { useState } from 'react'
import { useConnections, useSources } from '../../queries'
import { useWorkspace } from '../../state'
import { PageHeader, QueryView, SourcesTable } from '../../pages/common'

type ChannelSort = 'revenue' | 'conversion' | 'completed' | 'name'

export function SourcesPage() {
  const { t, locale } = useI18n()
  const { workspace } = useWorkspace()
  const query = useSources()
  const connections = useConnections()
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<ChannelSort>('revenue')

  return (
    <QueryView query={query}>
      {(d) => {
        const needle = search.trim().toLocaleLowerCase('ru')
        const filtered = needle
          ? d.rows.filter((row) =>
              channelLabel(row.channel, t).toLocaleLowerCase('ru').includes(needle),
            )
          : d.rows
        const rows = [...filtered].sort((a, b) => {
          if (sort === 'name') {
            return channelLabel(a.channel, t).localeCompare(channelLabel(b.channel, t), 'ru')
          }
          if (sort === 'conversion') {
            return (b.leadToCompletedRate ?? -1) - (a.leadToCompletedRate ?? -1)
          }
          if (sort === 'completed') return b.completed - a.completed
          return (b.verifiedRevenue ?? -1) - (a.verifiedRevenue ?? -1)
        })

        return (
          <div className="page channels-page">
            <PageHeader title={t('nav.sources')} />
            <div className="channels-summary-row">
              <MetricCard
                metric={d.coverage}
                currency={workspace.baseCurrency}
                connections={connections.data?.connections}
              />
              <div className="channels-summary-copy">
                <span>{t('sources.coverageTitle')}</span>
                <strong>{formatRatio(d.coverage.value, locale, 0)}</strong>
                <p>
                  {d.coverage.value === null
                    ? t('sources.coverageUnavailable')
                    : t('sources.coverageNote', {
                        percent: formatRatio(d.coverage.value, locale, 0),
                      })}
                </p>
              </div>
            </div>

            <Card className="channels-table-card" title={t('sources.title')}>
              <div className="channels-toolbar">
                <label className="channels-search">
                  <span className="sr-only">{t('sources.search')}</span>
                  <input
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder={t('sources.searchPlaceholder')}
                    type="search"
                  />
                </label>
                <label className="channels-sort">
                  <span>{t('sources.sort')}</span>
                  <select
                    value={sort}
                    onChange={(event) => setSort(event.target.value as ChannelSort)}
                  >
                    <option value="revenue">{t('sources.sort.revenue')}</option>
                    <option value="conversion">{t('sources.sort.conversion')}</option>
                    <option value="completed">{t('sources.sort.completed')}</option>
                    <option value="name">{t('sources.sort.name')}</option>
                  </select>
                </label>
                <span className="channels-result-count">
                  {t('sources.count', { count: rows.length })}
                </span>
              </div>
              <div className="channels-table-wrap">
                <SourcesTable rows={rows} currency={workspace.baseCurrency} />
              </div>
            </Card>
          </div>
        )
      }}
    </QueryView>
  )
}
