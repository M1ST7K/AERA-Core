import '@aera/ui/styles.css'
import 'react-grid-layout/css/styles.css'
import 'react-resizable/css/styles.css'
import './app.css'
import './visual-system.css'
import { Card, EmptyState, I18nProvider, Spinner, useI18n } from '@aera/ui'
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode, useEffect, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { API_URL, api, getSessionState, restoreSession, subscribeSession } from './api'
import { AuthScreen, VerificationRequiredScreen } from './pages/Auth'
import { CreateWorkspaceScreen } from './pages/CreateWorkspace'
import { router } from './router'
import { WorkspaceProvider } from './state'
import { WindowChrome } from './WindowChrome'

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false } },
})

// Nothing from a previous account may stay in memory after sign-out.
subscribeSession(() => {
  if (getSessionState().status !== 'signed_in') queryClient.clear()
})

function WorkspaceGate({ userId }: { userId: string }) {
  const { t } = useI18n()
  const client = useQueryClient()
  const bootstrap = useQuery({
    queryKey: ['bootstrap', userId],
    queryFn: () => api.bootstrap(),
    retry: 0,
  })
  useEffect(() => {
    if (bootstrap.data?.organization && bootstrap.data.onboarding)
      client.setQueryData(
        ['onboarding', bootstrap.data.organization.id],
        bootstrap.data.onboarding,
      )
    if (bootstrap.data?.organization && bootstrap.data.entitlements)
      client.setQueryData(
        ['entitlements', bootstrap.data.organization.id],
        bootstrap.data.entitlements,
      )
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
              <button type="button" className="aera-button" onClick={() => void bootstrap.refetch()}>
                {t('app.retry')}
              </button>
            }
          />
        </Card>
      </div>
    )
  }
  if (bootstrap.data.state === 'WORKSPACE_REQUIRED')
    return <CreateWorkspaceScreen onCreated={() => void bootstrap.refetch()} />
  return (
    <WorkspaceProvider
      workspaces={bootstrap.data.organizations}
      initialWorkspaceId={bootstrap.data.organization?.id}
    >
      <RouterProvider router={router} />
    </WorkspaceProvider>
  )
}

function Root() {
  const { t } = useI18n()
  const session = useSyncExternalStore(subscribeSession, getSessionState)
  useEffect(() => {
    void restoreSession()
  }, [])
  if (session.status === 'restoring') return <Spinner label={t('auth.restoring')} />
  if (session.status === 'signed_out') return <AuthScreen reason={session.reason} />
  if (session.status === 'verification_required')
    return <VerificationRequiredScreen email={session.user.email} />
  return <WorkspaceGate userId={session.user.id} />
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
