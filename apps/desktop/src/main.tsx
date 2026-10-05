import '@aera/ui/styles.css'
import 'react-grid-layout/css/styles.css'
import 'react-resizable/css/styles.css'
import './app.css'
import './visual-system.css'
import type { UserDto } from '@aera/contracts'
import { Card, EmptyState, I18nProvider, Spinner, useI18n } from '@aera/ui'
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode, useEffect, useSyncExternalStore, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { API_URL, api, getSessionState, restoreSession, subscribeSession } from './api'
import {
  CURRENT_DESKTOP_VERSION,
  desktopCompatibility,
  fetchAppConfig,
} from './app-config'
import { AdminPage } from './pages/Admin'
import { AuthScreen, VerificationRequiredScreen } from './pages/Auth'
import { CreateWorkspaceScreen } from './pages/CreateWorkspace'
import { router } from './router'
import { WorkspaceProvider } from './state'
import { WindowChrome } from './WindowChrome'

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false } },
})

// Nothing from a previous account may stay in memory after sign-out. Keep only the public,
// account-independent app-config query; clearing it would create a restore/sign-out refetch loop.
subscribeSession(() => {
  if (getSessionState().status !== 'signed_in') {
    queryClient.removeQueries({ predicate: ({ queryKey }) => queryKey[0] !== 'app-config' })
    queryClient.getMutationCache().clear()
  }
})

function WorkspaceGate({ user }: { user: UserDto }) {
  const { t } = useI18n()
  const client = useQueryClient()
  const bootstrap = useQuery({
    queryKey: ['bootstrap', user.id],
    queryFn: () => api.bootstrap(),
    retry: 0,
  })
  useEffect(() => {
    if (bootstrap.data?.organization && bootstrap.data.onboarding)
      client.setQueryData(['onboarding', bootstrap.data.organization.id], bootstrap.data.onboarding)
    if (bootstrap.data?.organization && bootstrap.data.entitlements)
      client.setQueryData(
        ['entitlements', bootstrap.data.organization.id],
        bootstrap.data.entitlements,
      )
    if (bootstrap.data?.notifications)
      client.setQueryData(['notifications-shell'], {
        items: [],
        unreadCount: bootstrap.data.notifications.unreadCount,
      })
  }, [bootstrap.data, client])

  if (bootstrap.isPending) return <Spinner label={t('app.loading')} />
  if (bootstrap.isError) {
    return (
      <div className="boot-error">
        <Card>
          <EmptyState
            title={t('app.apiUnavailable.title')}
            body={t('app.apiUnavailable.body', { url: API_URL })}
            action={
              <button
                type="button"
                className="aera-button"
                onClick={() => void bootstrap.refetch()}
              >
                {t('app.retry')}
              </button>
            }
          />
        </Card>
      </div>
    )
  }
  if (bootstrap.data.state === 'WORKSPACE_REQUIRED') {
    if (user.platformRole === 'ADMIN' || user.platformRole === 'SUPPORT') return <AdminPage />
    return <CreateWorkspaceScreen onCreated={() => void bootstrap.refetch()} />
  }
  return (
    <WorkspaceProvider
      workspaces={bootstrap.data.organizations}
      initialWorkspaceId={bootstrap.data.organization?.id}
    >
      <RouterProvider router={router} />
    </WorkspaceProvider>
  )
}

function subscribeHash(listener: () => void): () => void {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

const hashSnapshot = () => window.location.hash

const isAdminHash = (hash: string) =>
  hash === '#/admin' || hash.startsWith('#/admin?') || hash.startsWith('#/admin#')

function SystemGateScreen({
  title,
  body,
  action,
}: {
  title: string
  body: string
  action?: ReactNode
}) {
  return (
    <div className="boot-error">
      <Card>
        <EmptyState title={title} body={body} action={action} />
      </Card>
    </div>
  )
}

function Root() {
  const { t } = useI18n()
  const session = useSyncExternalStore(subscribeSession, getSessionState)
  const hash = useSyncExternalStore(subscribeHash, hashSnapshot)
  const appConfig = useQuery({
    queryKey: ['app-config'],
    queryFn: () => fetchAppConfig(API_URL),
    retry: 0,
    staleTime: 0,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  })
  const compatibility = appConfig.data ? desktopCompatibility(appConfig.data) : null

  useEffect(() => {
    if (compatibility === 'ok' || compatibility === 'update_available') void restoreSession()
  }, [compatibility])

  if (appConfig.isPending) return <Spinner label={t('app.loading')} />
  if (appConfig.isError || !appConfig.data || !compatibility) {
    return (
      <SystemGateScreen
        title={t('app.apiUnavailable.title')}
        body={t('app.apiUnavailable.body', { url: API_URL })}
        action={
          <button type="button" className="aera-button" onClick={() => void appConfig.refetch()}>
            {t('app.retry')}
          </button>
        }
      />
    )
  }

  const resolvedConfig = appConfig.data
  if (compatibility === 'maintenance') {
    return (
      <SystemGateScreen
        title="AERA временно недоступна"
        body="Мы проводим технические работы. Ваши данные сохранены — приложение продолжит работу после завершения обслуживания."
        action={
          <button type="button" className="aera-button" onClick={() => void appConfig.refetch()}>
            Проверить снова
          </button>
        }
      />
    )
  }
  if (compatibility === 'update_required') {
    return (
      <SystemGateScreen
        title="Нужно обновить AERA Desktop"
        body={`Установлена версия ${CURRENT_DESKTOP_VERSION}. Для безопасной работы требуется версия ${resolvedConfig.minimumDesktopVersion} или новее. Актуальная версия — ${resolvedConfig.latestDesktopVersion}.`}
        action={
          <button type="button" className="aera-button" onClick={() => void appConfig.refetch()}>
            Проверить снова
          </button>
        }
      />
    )
  }

  const withUpdateNotice = (content: ReactNode) => (
    <>
      {compatibility === 'update_available' && (
        <div className="auth-reason" role="status">
          Доступна AERA Desktop {resolvedConfig.latestDesktopVersion}. Сейчас установлена{' '}
          {CURRENT_DESKTOP_VERSION}; обновление не обязательно для продолжения работы.
        </div>
      )}
      {content}
    </>
  )

  if (session.status === 'restoring') return <Spinner label={t('auth.restoring')} />
  if (session.status === 'signed_out') return withUpdateNotice(<AuthScreen reason={session.reason} />)
  if (session.status === 'verification_required')
    return withUpdateNotice(<VerificationRequiredScreen email={session.user.email} />)
  const isOperator =
    session.user.platformRole === 'ADMIN' || session.user.platformRole === 'SUPPORT'
  if (isAdminHash(hash)) {
    if (isOperator)
      return withUpdateNotice(
        <AdminPage
          onExit={() => {
            window.location.hash = '#/'
          }}
        />,
      )
    window.location.replace('#/')
    return <Spinner label={t('app.loading')} />
  }
  return withUpdateNotice(<WorkspaceGate user={session.user} />)
}

function AppFrame() {
  return (
    <div className="app-frame">
      <WindowChrome />
      <div className="app-frame__content">
        <Root />
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <AppFrame />
      </QueryClientProvider>
    </I18nProvider>
  </StrictMode>,
)
