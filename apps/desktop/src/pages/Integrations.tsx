import { Card, ConnectionCard, useI18n } from '@aera/ui'
import { useConnections, useSyncConnection } from '../queries'
import { useWorkspace } from '../state'
import { PageHeader, QueryView } from './common'

export function IntegrationsPage() {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const query = useConnections()
  const sync = useSyncConnection()
  const canSync = workspace.role !== 'viewer'
  return (
    <QueryView query={query}>
      {(d) => {
        const now = new Date()
        const business = d.connections
          .filter((c) => c.kind === 'business')
          .sort((a, b) => a.position - b.position)
        const auxiliary = d.connections.filter((c) => c.kind === 'auxiliary')
        return (
          <div className="page">
            <PageHeader title={t('integrations.title')}>
              <span className="aera-muted">{t('integrations.slots', d.businessSlots)}</span>
            </PageHeader>
            <Card title={t('integrations.business')}>
              <div className="connection-grid">
                {business.map((c) => (
                  <ConnectionCard
                    key={c.id}
                    connection={c}
                    now={now}
                    syncing={sync.isPending && sync.variables === c.id}
                    {...(canSync && c.capabilities.polling
                      ? { onSync: () => sync.mutate(c.id) }
                      : {})}
                  />
                ))}
              </div>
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
