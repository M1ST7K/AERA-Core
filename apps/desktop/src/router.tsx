import { DemoBanner, useI18n } from '@aera/ui'
import {
  Link,
  Outlet,
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router'
import { useSyncExternalStore } from 'react'
import { getSessionState, logout, subscribeSession } from './api'
import { ConnectionDetailPage } from './pages/ConnectionDetail'
import { CustomersPage } from './pages/Customers'
import { DataQualityPage } from './pages/DataQuality'
import { FunnelPage } from './pages/Funnel'
import { InsightsPage } from './pages/Insights'
import { IntegrationsPage } from './pages/Integrations'
import { OverviewPage } from './pages/Overview'
import { RevenuePage } from './pages/Revenue'
import { SettingsPage } from './pages/Settings'
import { SourceWizardPage } from './pages/SourceWizard'
import { SourcesPage } from './pages/Sources'
import { PERIOD_OPTIONS, useWorkspace, type PeriodDays } from './state'

const NAV = [
  { to: '/', key: 'nav.overview' },
  { to: '/funnel', key: 'nav.funnel' },
  { to: '/sources', key: 'nav.sources' },
  { to: '/revenue', key: 'nav.revenue' },
  { to: '/customers', key: 'nav.customers' },
  { to: '/insights', key: 'nav.insights' },
  { to: '/data-quality', key: 'nav.dataQuality' },
  { to: '/integrations', key: 'nav.integrations' },
  { to: '/settings', key: 'nav.settings' },
] as const

function Layout() {
  const { t } = useI18n()
  const { workspace, workspaces, selectWorkspace, days, setDays } = useWorkspace()
  const session = useSyncExternalStore(subscribeSession, getSessionState)
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand__mark">A</span>
          <span className="brand__name">{t('app.name')}</span>
        </div>
        <nav className="nav">
          {NAV.map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className="nav__item"
              activeProps={{ className: 'nav__item is-active' }}
              activeOptions={{ exact: item.to === '/' }}
            >
              {t(item.key)}
            </Link>
          ))}
        </nav>
        <div className="sidebar__foot">
          {workspaces.length > 1 ? (
            <select
              aria-label={t('settings.workspace')}
              value={workspace.id}
              onChange={(e) => selectWorkspace(e.target.value)}
            >
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.isDemo ? `${w.name} · ${t('workspace.demo')}` : w.name}
                </option>
              ))}
            </select>
          ) : (
            <div className="aera-muted">{workspace.name}</div>
          )}
          {session.status === 'signed_in' && (
            <div className="sidebar__user">
              <span className="aera-muted">{session.user.email ?? session.user.displayName}</span>
              <button type="button" className="link-button" onClick={() => void logout()}>
                {t('auth.logout')}
              </button>
            </div>
          )}
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="topbar__title">{workspace.name}</div>
          <label className="period">
            <span className="aera-muted">{t('period.label')}</span>
            <select value={days} onChange={(e) => setDays(Number(e.target.value) as PeriodDays)}>
              {PERIOD_OPTIONS.map((d) => (
                <option key={d} value={d}>
                  {t(`period.${d}`)}
                </option>
              ))}
            </select>
          </label>
        </header>
        <main className="content">
          {workspace.isDemo && <DemoBanner />}
          <Outlet />
        </main>
      </div>
    </div>
  )
}

const rootRoute = createRootRoute({ component: Layout })
const getParentRoute = () => rootRoute

export const connectionRoute = createRoute({
  getParentRoute,
  path: '/integrations/$connectionId',
  component: ConnectionDetailPage,
})

const routeTree = rootRoute.addChildren([
  createRoute({ getParentRoute, path: '/', component: OverviewPage }),
  createRoute({ getParentRoute, path: '/funnel', component: FunnelPage }),
  createRoute({ getParentRoute, path: '/sources', component: SourcesPage }),
  createRoute({ getParentRoute, path: '/revenue', component: RevenuePage }),
  createRoute({ getParentRoute, path: '/customers', component: CustomersPage }),
  createRoute({ getParentRoute, path: '/insights', component: InsightsPage }),
  createRoute({ getParentRoute, path: '/data-quality', component: DataQualityPage }),
  createRoute({ getParentRoute, path: '/integrations', component: IntegrationsPage }),
  createRoute({ getParentRoute, path: '/integrations/new', component: SourceWizardPage }),
  connectionRoute,
  createRoute({ getParentRoute, path: '/settings', component: SettingsPage }),
])

/** Hash history: the Tauri webview serves a single static index.html. */
export const router = createRouter({ routeTree, history: createHashHistory() })

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
