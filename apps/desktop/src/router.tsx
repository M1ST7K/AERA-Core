import { Card, DemoBanner, EmptyState, Spinner, useI18n } from '@aera/ui'
import { useQuery } from '@tanstack/react-query'
import {
  Link,
  Outlet,
  createHashHistory,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  useNavigate,
  useRouterState,
} from '@tanstack/react-router'
import { useEffect, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import { api, getSessionState, logout, subscribeSession } from './api'
import { useConnections, useEntitlements, useOnboarding } from './queries'
import { OverviewPage } from './features/overview/Overview'
import { PERIOD_OPTIONS, useWorkspace, type PeriodDays } from './state'

const FunnelPage = lazyRouteComponent(() => import('./pages/Funnel'), 'FunnelPage')
const SourcesPage = lazyRouteComponent(
  () => import('./features/connections/Sources'),
  'SourcesPage',
)
const RevenuePage = lazyRouteComponent(() => import('./pages/Revenue'), 'RevenuePage')
const CustomersPage = lazyRouteComponent(() => import('./pages/Customers'), 'CustomersPage')
const InsightsPage = lazyRouteComponent(() => import('./pages/Insights'), 'InsightsPage')
const DataQualityPage = lazyRouteComponent(() => import('./pages/DataQuality'), 'DataQualityPage')
const IntegrationsPage = lazyRouteComponent(
  () => import('./features/connections/Integrations'),
  'IntegrationsPage',
)
const SourceWizardPage = lazyRouteComponent(
  () => import('./features/connections/SourceWizard'),
  'SourceWizardPage',
)
const ConnectionDetailPage = lazyRouteComponent(
  () => import('./features/connections/ConnectionDetail'),
  'ConnectionDetailPage',
)
const SettingsPage = lazyRouteComponent(() => import('./pages/Settings'), 'SettingsPage')
const NotificationsPage = lazyRouteComponent(
  () => import('./pages/Notifications'),
  'NotificationsPage',
)
const ProfileSettingsPage = lazyRouteComponent(
  () => import('./pages/ProfileSettings'),
  'ProfileSettingsPage',
)
const SecuritySettingsPage = lazyRouteComponent(
  () => import('./pages/SecuritySettings'),
  'SecuritySettingsPage',
)
const CompanySettingsPage = lazyRouteComponent(
  () => import('./pages/CompanySettings'),
  'CompanySettingsPage',
)
const TeamSettingsPage = lazyRouteComponent(
  () => import('./pages/TeamSettings'),
  'TeamSettingsPage',
)
const PricingPage = lazyRouteComponent(() => import('./pages/Pricing'), 'PricingPage')
const BillingPage = lazyRouteComponent(() => import('./pages/Billing'), 'BillingPage')
const BillingHistoryPage = lazyRouteComponent(
  () => import('./pages/BillingHistory'),
  'BillingHistoryPage',
)
const BillingResultPage = lazyRouteComponent(
  () => import('./pages/BillingResult'),
  'BillingResultPage',
)

function BillingOwnerGate({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const { workspace } = useWorkspace()
  const navigate = useNavigate()

  if (workspace.permissions.includes('billing.manage')) return children

  return (
    <div className="page">
      <Card>
        <EmptyState
          title={t('billing.ownerOnly')}
          action={
            <button
              type="button"
              className="aera-button aera-button--secondary"
              onClick={() => void navigate({ to: '/settings' })}
            >
              {t('nav.settings')}
            </button>
          }
        />
      </Card>
    </div>
  )
}

const BillingCenterRoute = () => (
  <BillingOwnerGate>
    <BillingPage />
  </BillingOwnerGate>
)
const BillingHistoryRoute = () => (
  <BillingOwnerGate>
    <BillingHistoryPage />
  </BillingOwnerGate>
)
const BillingResultRoute = () => (
  <BillingOwnerGate>
    <BillingResultPage />
  </BillingOwnerGate>
)

/**
 * Root owns the actual platform Admin surface outside WorkspaceProvider.
 * Registering the path here prevents TanStack hash history from treating #/admin as an
 * unmatched route during the same hashchange tick before Root unmounts RouterProvider.
 */
function AdminBridgeRoute() {
  return null
}

const NAV = [
  { to: '/', key: 'nav.overview', icon: 'overview' },
  { to: '/insights', key: 'nav.insights', icon: 'insights' },
  { to: '/funnel', key: 'nav.funnel', icon: 'funnel' },
  { to: '/sources', key: 'nav.sources', icon: 'sources' },
  { to: '/revenue', key: 'nav.revenue', icon: 'revenue' },
  { to: '/customers', key: 'nav.customers', icon: 'customers' },
  { to: '/data-quality', key: 'nav.dataQuality', icon: 'quality' },
  { to: '/integrations', key: 'nav.integrations', icon: 'integrations' },
  { to: '/settings', key: 'nav.settings', icon: 'settings' },
] as const

type NavIconName = (typeof NAV)[number]['icon']

function NavIcon({ name }: { name: NavIconName }) {
  const paths: Record<NavIconName, string[]> = {
    overview: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z'],
    insights: [
      'm12 3 1.4 4.1L17.5 8.5l-4.1 1.4L12 14l-1.4-4.1-4.1-1.4 4.1-1.4L12 3Z',
      'm18 14 .8 2.2L21 17l-2.2.8L18 20l-.8-2.2L15 17l2.2-.8L18 14Z',
    ],
    funnel: ['M4 5h16', 'M7 10h10', 'M10 15h4', 'M12 15v4'],
    sources: ['M5 5h14v4H5z', 'M5 15h14v4H5z', 'M8 9v6', 'M16 9v6'],
    revenue: ['M7 7h8a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h8', 'M12 3v18'],
    customers: [
      'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z',
      'M3 21v-2a6 6 0 0 1 12 0v2',
      'M16 8a3 3 0 1 1 0 6',
      'M17 17a5 5 0 0 1 4 4',
    ],
    quality: ['m12 3 7 3v5c0 4.8-2.8 8-7 10-4.2-2-7-5.2-7-10V6l7-3Z', 'm9 12 2 2 4-5'],
    integrations: ['M8 8h8v8H8z', 'M3 12h5', 'M16 12h5', 'M12 3v5', 'M12 16v5'],
    settings: [
      'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z',
      'M12 2v3',
      'M12 19v3',
      'M2 12h3',
      'M19 12h3',
      'm4.9 4.9 2.1 2.1',
      'm17 17 2.1 2.1',
      'm19.1 4.9-2.1 2.1',
      'm7 17-2.1 2.1',
    ],
  }
  return (
    <svg className="nav__icon" viewBox="0 0 24 24" aria-hidden="true">
      {paths[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  )
}

function Layout() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { workspace, workspaces, selectWorkspace, days, setDays } = useWorkspace()
  const session = useSyncExternalStore(subscribeSession, getSessionState)
  const connections = useConnections()
  const onboarding = useOnboarding()
  const entitlements = useEntitlements()
  const notificationSummary = useQuery({
    queryKey: ['notifications-shell'],
    queryFn: () => api.notifications({ unreadOnly: true, limit: 1 }),
    staleTime: 15_000,
    refetchInterval: 60_000,
  })
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const onboardingReady = workspace.isDemo || onboarding.data?.currentStep === 'READY'
  const accessMode = entitlements.data?.accessMode
  const commercialBlocked = onboardingReady && accessMode === 'BLOCKED'
  const readOnly = onboardingReady && accessMode === 'READ_ONLY'
  const billingAccessibleRoute =
    pathname === '/pricing' ||
    pathname === '/notifications' ||
    pathname.startsWith('/billing/result') ||
    pathname.startsWith('/settings')
  const onboardingSafeRoute =
    pathname === '/integrations/new' ||
    billingAccessibleRoute ||
    /^\/integrations\/[^/]+$/.test(pathname)
  const onboardingBlocked = !onboardingReady && (onboarding.isPending || !onboardingSafeRoute)

  useEffect(() => {
    if (
      !workspace.isDemo &&
      onboarding.data &&
      onboarding.data.currentStep !== 'READY' &&
      !onboardingSafeRoute
    )
      void navigate({ to: '/integrations/new', replace: true })
  }, [navigate, onboarding.data, onboardingSafeRoute, workspace.isDemo])
  useEffect(() => {
    if (
      onboardingReady &&
      accessMode !== undefined &&
      accessMode !== 'FULL' &&
      pathname === '/integrations/new'
    )
      void navigate({ to: '/settings', replace: true })
  }, [accessMode, navigate, onboardingReady, pathname])

  const [search, setSearch] = useState('')
  const [searchFocused, setSearchFocused] = useState(false)
  const searchMatches = search.trim()
    ? NAV.filter((item) =>
        t(item.key).toLocaleLowerCase('ru').includes(search.trim().toLocaleLowerCase('ru')),
      )
    : []

  const submitSearch = (event: FormEvent) => {
    event.preventDefault()
    const query = search.trim().toLocaleLowerCase('ru')
    if (!query) return
    const match = NAV.find((item) => t(item.key).toLocaleLowerCase('ru').includes(query))
    if (match) {
      void navigate({ to: match.to })
      setSearch('')
      setSearchFocused(false)
    }
  }

  const userName =
    session.status === 'signed_in'
      ? (session.user.displayName ?? session.user.email?.split('@')[0] ?? 'AERA')
      : 'AERA'
  const platformOperator =
    session.status === 'signed_in' &&
    (session.user.platformRole === 'ADMIN' || session.user.platformRole === 'SUPPORT')

  return (
    <div className="shell" data-theme="pearl">
      <aside className="sidebar aera-pearl-surface liquid-glass liquid-glass--sidebar">
        <svg
          className="sidebar__liquid-art"
          viewBox="0 0 220 900"
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="sidebar-liquid-ribbon" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0" stopColor="#a7b8ff" stopOpacity="0.58" />
              <stop offset="0.42" stopColor="#d5c5ff" stopOpacity="0.35" />
              <stop offset="1" stopColor="#a8e4ff" stopOpacity="0.12" />
            </linearGradient>
            <linearGradient id="sidebar-liquid-glint" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0" stopColor="#ffffff" stopOpacity="0.12" />
              <stop offset="0.55" stopColor="#ffffff" stopOpacity="0.82" />
              <stop offset="1" stopColor="#ffffff" stopOpacity="0.16" />
            </linearGradient>
          </defs>
          <path
            d="M-65 900C-30 730 2 655 48 553c43-96 124-153 181-298l55 645Z"
            fill="url(#sidebar-liquid-ribbon)"
          />
          <path
            d="M-36 900C-5 736 29 660 69 559c42-106 119-173 175-310"
            fill="none"
            stroke="url(#sidebar-liquid-glint)"
            strokeWidth="2.5"
          />
          <path
            d="M-9 900c27-144 59-226 94-318 44-117 112-190 159-311"
            fill="none"
            stroke="url(#sidebar-liquid-glint)"
            strokeWidth="1.4"
            opacity="0.75"
          />
          <path
            d="M20 900c29-129 54-215 87-300 41-107 96-184 137-298"
            fill="none"
            stroke="url(#sidebar-liquid-glint)"
            strokeWidth="1"
            opacity="0.56"
          />
        </svg>
        <div className="brand">
          <span className="brand__mark" aria-hidden="true">
            <i className="brand__diamond brand__diamond--a" />
            <i className="brand__diamond brand__diamond--b" />
          </span>
          <span className="brand__name">{t('app.name')}</span>
        </div>
        <nav className="nav">
          {NAV.filter((item) => item.to !== '/settings').map((item) => (
            <Link
              key={item.to}
              to={item.to}
              className="nav__item"
              activeProps={{ className: 'nav__item is-active' }}
              activeOptions={{ exact: item.to === '/' }}
            >
              <NavIcon name={item.icon} />
              <span>{t(item.key)}</span>
            </Link>
          ))}
        </nav>
        <div className="sidebar__foot">
          {platformOperator && (
            <a href="#/admin" className="sidebar-settings-link sidebar-admin-link">
              <svg className="nav__icon" viewBox="0 0 24 24" aria-hidden="true">
                <path d="m12 3 7 3v5c0 4.8-2.8 8-7 10-4.2-2-7-5.2-7-10V6l7-3Z" />
                <path d="M9 12h6" />
                <path d="M12 9v6" />
              </svg>
              <span>AERA Admin</span>
            </a>
          )}
          <Link to="/settings" className="sidebar-settings-link">
            <NavIcon name="settings" />
            <span>{t('nav.settings')}</span>
          </Link>
          <div className="workspace-card">
            <div className="workspace-card__avatar">{workspace.name.slice(0, 1).toUpperCase()}</div>
            <div className="workspace-card__copy">
              <strong>{workspace.name}</strong>
              <span>
                {workspace.role === 'owner' ? t('role.owner') : t(`role.${workspace.role}`)}
              </span>
            </div>
          </div>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="topbar__workspace">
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
              <span>{workspace.name}</span>
            )}
          </div>
          <div className="topbar-search-wrap">
            <form
              className="topbar-search liquid-glass liquid-glass--search"
              onSubmit={submitSearch}
              role="search"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="11" cy="11" r="6.5" />
                <path d="m16 16 4 4" />
              </svg>
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => window.setTimeout(() => setSearchFocused(false), 120)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setSearch('')
                    setSearchFocused(false)
                  }
                }}
                placeholder={t('app.search')}
                aria-label={t('app.search')}
                aria-controls="section-search-results"
                aria-expanded={searchFocused && search.trim().length > 0}
              />
            </form>
            {searchFocused && search.trim() && (
              <div className="topbar-search-results" id="section-search-results" role="listbox">
                {searchMatches.length ? (
                  searchMatches.map((item) => (
                    <button
                      key={item.to}
                      type="button"
                      role="option"
                      aria-selected="false"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        void navigate({ to: item.to })
                        setSearch('')
                        setSearchFocused(false)
                      }}
                    >
                      {t(item.key)}
                    </button>
                  ))
                ) : (
                  <span>{t('app.searchEmpty')}</span>
                )}
              </div>
            )}
          </div>
          <label className="period">
            <span className="period__icon" aria-hidden="true">
              ▣
            </span>
            <select value={days} onChange={(e) => setDays(Number(e.target.value) as PeriodDays)}>
              {PERIOD_OPTIONS.map((d) => (
                <option key={d} value={d}>
                  {t(`period.${d}`)}
                </option>
              ))}
            </select>
          </label>
          <Link
            to="/notifications"
            className="topbar-notifications"
            aria-label="Уведомления"
            title="Уведомления"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9Z" />
              <path d="M10 21h4" />
            </svg>
            {(notificationSummary.data?.unreadCount ?? 0) > 0 && (
              <span className="topbar-notifications__badge">
                {Math.min(notificationSummary.data!.unreadCount, 99)}
              </span>
            )}
          </Link>
          <div className="topbar-profile">
            <div className="topbar-profile__avatar">{userName.slice(0, 1).toUpperCase()}</div>
            <div className="topbar-profile__copy">
              <strong>{userName}</strong>
              <span>
                {workspace.role === 'owner' ? t('role.owner') : t(`role.${workspace.role}`)}
              </span>
            </div>
            {session.status === 'signed_in' && (
              <button
                type="button"
                className="topbar-profile__logout"
                aria-label={t('auth.logout')}
                title={t('auth.logout')}
                onClick={() => void logout()}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M10 5H6v14h4" />
                  <path d="M14 8l4 4-4 4" />
                  <path d="M18 12H9" />
                </svg>
              </button>
            )}
          </div>
        </header>
        <main className="content">
          {workspace.isDemo && <DemoBanner />}
          {!workspace.isDemo &&
            connections.data?.connections.some((connection) =>
              connection.displayName.startsWith('AERA Self-Test'),
            ) && (
              <div className="synthetic-data-banner" role="status">
                {t('workspace.syntheticDataWarning')}
              </div>
            )}
          {readOnly && (
            <div className="synthetic-data-banner" role="status">
              {t('access.readOnly')}
            </div>
          )}
          {commercialBlocked && !billingAccessibleRoute ? (
            <div className="boot-error">
              <Card>
                <EmptyState
                  title={t('access.blocked.title')}
                  body={t('access.blocked.body')}
                  action={
                    <button
                      type="button"
                      className="aera-button"
                      onClick={() => void navigate({ to: '/settings' })}
                    >
                      {t('access.openSettings')}
                    </button>
                  }
                />
              </Card>
            </div>
          ) : onboardingBlocked ? (
            <Spinner label={t('app.loading')} />
          ) : (
            <Outlet />
          )}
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
  createRoute({ getParentRoute, path: '/admin', component: AdminBridgeRoute }),
  createRoute({ getParentRoute, path: '/funnel', component: FunnelPage }),
  createRoute({ getParentRoute, path: '/sources', component: SourcesPage }),
  createRoute({ getParentRoute, path: '/revenue', component: RevenuePage }),
  createRoute({ getParentRoute, path: '/customers', component: CustomersPage }),
  createRoute({ getParentRoute, path: '/insights', component: InsightsPage }),
  createRoute({ getParentRoute, path: '/data-quality', component: DataQualityPage }),
  createRoute({ getParentRoute, path: '/integrations', component: IntegrationsPage }),
  createRoute({ getParentRoute, path: '/integrations/new', component: SourceWizardPage }),
  connectionRoute,
  createRoute({ getParentRoute, path: '/notifications', component: NotificationsPage }),
  createRoute({ getParentRoute, path: '/pricing', component: PricingPage }),
  createRoute({ getParentRoute, path: '/billing/result', component: BillingResultRoute }),
  createRoute({ getParentRoute, path: '/settings/profile', component: ProfileSettingsPage }),
  createRoute({ getParentRoute, path: '/settings/security', component: SecuritySettingsPage }),
  createRoute({ getParentRoute, path: '/settings/company', component: CompanySettingsPage }),
  createRoute({ getParentRoute, path: '/settings/team', component: TeamSettingsPage }),
  createRoute({ getParentRoute, path: '/settings/billing', component: BillingCenterRoute }),
  createRoute({
    getParentRoute,
    path: '/settings/billing/history',
    component: BillingHistoryRoute,
  }),
  createRoute({ getParentRoute, path: '/settings', component: SettingsPage }),
])

/** Hash history: the Tauri webview serves a single static index.html. */
export const router = createRouter({ routeTree, history: createHashHistory() })

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router
  }
}
