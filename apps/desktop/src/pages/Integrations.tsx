import { Card, ConnectionCard, EmptyState, useI18n } from '@aera/ui'
import { Link } from '@tanstack/react-router'
import { useConnections, useSyncConnection } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader, QueryView, SyncStateBadge } from './common'

export function IntegrationsPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useConnections()
  const sync = useSyncConnection()
  const canManage = workspace.role !== 'viewer'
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
              {canManage && !workspace.isDemo && (
                <Link
                  to="/integrations/new"
                  className={`aera-button${full ? ' is-disabled' : ''}`}
                  disabled={full}
                  data-testid="add-source"
                >
                  {t('integrations.addSource')}
                </Link>
              )}
            </PageHeader>
            {full && canManage && !workspace.isDemo && (
              <p className="aera-muted note">{t('integrations.slotsFull')}</p>
            )}
            <Card title={t('integrations.business')}>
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
            </Card>
            {auxiliary.length > 0 && (
              <Card title={t('integrations.auxiliary')}>
                <div className="connection-grid">
                  {auxiliary.map((c) => (
                    <ConnectionCard key={c.id} connection={c} now={now} />
                  ))}
                </div>
              </Card>
            )}
          </div>
        )
      }}
    </QueryView>
  )
}
