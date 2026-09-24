import '@aera/ui/styles.css'
import './app.css'
import { Card, EmptyState, I18nProvider, Spinner, useI18n } from '@aera/ui'
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { RouterProvider } from '@tanstack/react-router'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { API_URL, api, ensureSession } from './api'
import { router } from './router'
import { WorkspaceProvider } from './state'

const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false } },
})

function Boot() {
  const { t } = useI18n()
  const me = useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      await ensureSession()
      return api.me()
    },
    retry: 0,
  })
  if (me.isPending) return <Spinner label={t('app.loading')} />
  const workspace = me.data?.workspaces[0]
  if (me.isError || !workspace) {
    return (
      <div className="boot-error">
        <Card>
          <EmptyState
            title={t('app.apiUnavailable.title')}
            body={t('app.apiUnavailable.body', { url: API_URL })}
            action={
              <button type="button" className="aera-button" onClick={() => void me.refetch()}>
                {t('app.retry')}
              </button>
            }
          />
        </Card>
      </div>
    )
  }
  return (
    <WorkspaceProvider workspace={workspace}>
      <RouterProvider router={router} />
    </WorkspaceProvider>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nProvider>
      <QueryClientProvider client={queryClient}>
        <Boot />
      </QueryClientProvider>
    </I18nProvider>
  </StrictMode>,
)
