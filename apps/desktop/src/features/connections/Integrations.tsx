import { ConnectionCard, EmptyState, type MessageKey, useI18n } from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useConnections, useIntegrationCatalog, useSyncConnection } from '../../queries'
import { useWorkspace } from '../../state'
import { PageHeader, QueryView, SyncStateBadge } from '../../pages/common'

const STATUS_MESSAGE = {
  production: 'integrations.catalog.status.production',
  beta: 'integrations.catalog.status.beta',
  development: 'integrations.catalog.status.development',
  planned: 'integrations.catalog.status.planned',
} as const satisfies Record<string, MessageKey>

const CATEGORY_MESSAGE: Record<string, MessageKey> = {
  crm: 'integrations.category.crm',
  sales: 'integrations.category.sales',
  orders: 'integrations.category.orders',
  erp: 'integrations.category.erp',
  bookings: 'integrations.category.bookings',
  inventory: 'integrations.category.inventory',
  payments: 'integrations.category.payments',
  advertising: 'integrations.category.advertising',
  analytics: 'integrations.category.analytics',
  call_tracking: 'integrations.category.callTracking',
  marketplace: 'integrations.category.marketplace',
  accounting: 'integrations.category.accounting',
  observability: 'integrations.category.observability',
  support: 'integrations.category.support',
  other: 'integrations.category.other',
  custom_api: 'integrations.category.customApi',
  file_import: 'integrations.category.fileImport',
}

export function IntegrationsPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useConnections()
  const catalog = useIntegrationCatalog()
  const sync = useSyncConnection()
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('all')
  const canManage = workspace.role !== 'viewer'

  const catalogProviders = catalog.data?.providers ?? []
  const catalogCategories = [...new Set(catalogProviders.flatMap((provider) => provider.categories))]
  const needle = search.trim().toLocaleLowerCase('ru-RU')
  const visibleProviders = catalogProviders.filter(
    (provider) =>
      (category === 'all' || provider.categories.includes(category as never)) &&
      (!needle ||
        provider.displayName.toLocaleLowerCase('ru-RU').includes(needle) ||
        provider.providerKey.toLocaleLowerCase('ru-RU').includes(needle)),
  )

  const categoryName = (key: string) => {
    const message = CATEGORY_MESSAGE[key]
    return message ? t(message) : key
  }

  return (
    <QueryView query={query}>
      {(d) => {
        const now = new Date()
        const business = d.connections
          .filter((c) => c.kind === 'business')
          .sort((a, b) => a.position - b.position)
        const auxiliary = d.connections.filter((c) => c.kind === 'auxiliary')
        const full = d.businessSlots.used >= d.businessSlots.max
        return (
          <div className="page">
            <PageHeader title={t('integrations.title')}>
              <span className="aera-muted">
                {t('integrations.slots', d.businessSlots)}
                {workspace.expectedBusinessSources !== null &&
                  ` · ${t('integrations.planned', { count: workspace.expectedBusinessSources })}`}
              </span>
              {canManage && !workspace.isDemo && !full && (
                <Link to="/integrations/new" className="aera-button" data-testid="add-source">
                  {t('integrations.addSource')}
                </Link>
              )}
            </PageHeader>

            {full && canManage && !workspace.isDemo && (
              <p className="aera-muted note">{t('integrations.slotsFull')}</p>
            )}

            <section className="integration-section">
              <div className="integration-section__head">
                <h2>{t('integrations.business')}</h2>
                <span className="integration-section__count">
                  {business.length}/{d.businessSlots.max}
                </span>
              </div>
              {business.length === 0 ? (
                <EmptyState
                  title={t('integrations.empty.title')}
                  body={t('integrations.empty.body')}
                />
              ) : (
                <div className="connection-grid">
                  {business.map((c) => {
                    const showSyncState = c.syncState !== 'succeeded' && c.syncState !== 'stale'
                    const showDetails = c.resources.length > 0
                    return (
                      <div key={c.id} className="connection-tile">
                        <ConnectionCard
                          connection={c}
                          now={now}
                          syncing={sync.isPending && sync.variables === c.id}
                          {...(canManage && c.capabilities.polling
                            ? { onSync: () => sync.mutate(c.id) }
                            : {})}
                        />
                        {(showSyncState || showDetails) && (
                          <div className="connection-tile__foot">
                            {showSyncState && <SyncStateBadge state={c.syncState} />}
                            {showDetails && (
                              <Link
                                to="/integrations/$connectionId"
                                params={{ connectionId: c.id }}
                                className="insight__link"
                              >
                                {t('integrations.details')} →
                              </Link>
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}
            </section>

            {auxiliary.length > 0 && (
              <section className="integration-section integration-section--secondary">
                <div className="integration-section__head">
                  <h2>{t('integrations.auxiliary')}</h2>
                  <span className="integration-section__count">{auxiliary.length}</span>
                </div>
                <div className="connection-grid">
                  {auxiliary.map((c) => (
                    <ConnectionCard key={c.id} connection={c} now={now} />
                  ))}
                </div>
              </section>
            )}

            <section className="integration-section integration-catalog">
              <div className="integration-section__head">
                <h2>{t('integrations.catalog.title')}</h2>
                {!catalog.isPending && !catalog.isError && (
                  <span className="integration-section__count">{catalogProviders.length}</span>
                )}
              </div>

              <div className="integration-catalog__toolbar">
                <input
                  className="integration-catalog__search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder={t('integrations.catalog.search')}
                  aria-label={t('integrations.catalog.search')}
                />
                <select
                  className="integration-catalog__category"
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                  aria-label={t('integrations.catalog.category')}
                >
                  <option value="all">{t('integrations.catalog.allCategories')}</option>
                  {catalogCategories.map((item) => (
                    <option key={item} value={item}>
                      {categoryName(item)}
                    </option>
                  ))}
                </select>
              </div>

              {catalog.isPending && (
                <p className="aera-muted note">{t('integrations.catalog.loading')}</p>
              )}
              {catalog.isError && (
                <p className="aera-muted note">{t('integrations.catalog.error')}</p>
              )}
              {!catalog.isPending && !catalog.isError && visibleProviders.length === 0 && (
                <EmptyState
                  title={t('integrations.catalog.empty')}
                  body={t('integrations.catalog.emptyBody')}
                />
              )}
              {visibleProviders.length > 0 && (
                <div className="connector-catalog-grid">
                  {visibleProviders.map((provider) => (
                    <article className="connector-catalog-card" key={provider.providerKey}>
                      <div className="connector-catalog-card__head">
                        <div>
                          <strong>{provider.displayName}</strong>
                          <div className="connector-catalog-card__key">{provider.providerKey}</div>
                        </div>
                        <span
                          className={`connector-catalog-status connector-catalog-status--${provider.implementationStatus}`}
                        >
                          {t(STATUS_MESSAGE[provider.implementationStatus])}
                        </span>
                      </div>
                      <div className="connector-catalog-card__categories">
                        {provider.categories.map((item) => (
                          <span key={item}>{categoryName(item)}</span>
                        ))}
                      </div>
                      <div className="connector-catalog-card__foot">
                        {provider.connectable && canManage && !workspace.isDemo && !full ? (
                          <Link to="/integrations/new" className="aera-button aera-button--secondary">
                            {t('integrations.catalog.connect')}
                          </Link>
                        ) : provider.liveVerification === 'required' ? (
                          <span className="aera-muted">
                            {t('integrations.catalog.liveVerificationRequired')}
                          </span>
                        ) : (
                          <span className="aera-muted">{t('integrations.catalog.notConnectable')}</span>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </div>
        )
      }}
    </QueryView>
  )
}
