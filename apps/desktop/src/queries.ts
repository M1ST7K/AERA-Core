import type { ConnectionsDto, SyncUiState, UpdateDashboardLayoutDto } from '@aera/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from './api'
import { useWorkspace } from './state'

/** States in which the worker is still expected to change something soon. */
export const IN_FLIGHT: ReadonlySet<SyncUiState> = new Set(['queued', 'syncing'])
const POLL_MS = 2_000

/** All server data goes through TanStack Query; the client computes no business metrics. */
export function useDashboardLayout() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['dashboard-layout', workspace.id, 'overview'],
    queryFn: () => api.dashboardLayout(workspace.id),
    staleTime: 60_000,
  })
}

export function useSaveDashboardLayout() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (layout: UpdateDashboardLayoutDto) =>
      api.updateDashboardLayout(workspace.id, layout),
    onSuccess: (result) =>
      client.setQueryData(['dashboard-layout', workspace.id, 'overview'], result),
  })
}

export function useBillingCenter() {
  const { workspace } = useWorkspace()
  const canManageBilling = !workspace.isDemo && workspace.permissions.includes('billing.manage')
  return useQuery({
    queryKey: ['billing-center', workspace.id],
    queryFn: () => api.billingCenter(workspace.id),
    enabled: canManageBilling,
    staleTime: 30_000,
  })
}

function useRefreshCommercialProjection() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['billing-center', workspace.id] }),
      client.invalidateQueries({ queryKey: ['workspace-entitlements', workspace.id] }),
    ])
  }
}

export function useCancelBillingSubscription() {
  const { workspace } = useWorkspace()
  const refresh = useRefreshCommercialProjection()
  return useMutation({
    mutationFn: () => api.cancelBillingSubscription(workspace.id),
    onSuccess: refresh,
  })
}

export function useResumeBillingSubscription() {
  const { workspace } = useWorkspace()
  const refresh = useRefreshCommercialProjection()
  return useMutation({
    mutationFn: () => api.resumeBillingSubscription(workspace.id),
    onSuccess: refresh,
  })
}

export function useDashboard() {
  const { workspace, days } = useWorkspace()
  return useQuery({
    queryKey: ['dashboard', workspace.id, days],
    queryFn: () => api.dashboard(workspace.id, { days }),
    refetchInterval: (q) =>
      q.state.data?.connections.some((c) => IN_FLIGHT.has(c.syncState)) ? POLL_MS : false,
  })
}

export function useFunnel() {
  const { workspace, days } = useWorkspace()
  return useQuery({
    queryKey: ['funnel', workspace.id, days],
    queryFn: () => api.funnel(workspace.id, { days }),
  })
}

export function useSources() {
  const { workspace, days } = useWorkspace()
  return useQuery({
    queryKey: ['sources', workspace.id, days],
    queryFn: () => api.sources(workspace.id, { days }),
  })
}

export function useRevenue() {
  const { workspace, days } = useWorkspace()
  return useQuery({
    queryKey: ['revenue', workspace.id, days],
    queryFn: () => api.revenue(workspace.id, { days }),
  })
}

export function useInsights() {
  const { workspace, days } = useWorkspace()
  return useQuery({
    queryKey: ['insights', workspace.id, days],
    queryFn: () => api.insights(workspace.id, { days }),
  })
}

export function useDataQuality() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['data-quality', workspace.id],
    queryFn: () => api.dataQuality(workspace.id),
  })
}

const anyInFlight = (data: ConnectionsDto | undefined) =>
  data?.connections.some((c) => IN_FLIGHT.has(c.syncState)) ?? false

export function useConnections() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['connections', workspace.id],
    queryFn: () => api.connections(workspace.id),
    refetchInterval: (q) => (anyInFlight(q.state.data) ? POLL_MS : false),
  })
}

export function useConnection(connectionId: string) {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useQuery({
    queryKey: ['connection', workspace.id, connectionId],
    queryFn: async () => {
      const detail = await api.connection(workspace.id, connectionId)
      // A finished sync changes every derived view.
      if (!IN_FLIGHT.has(detail.connection.syncState))
        void client.invalidateQueries({ queryKey: ['dashboard', workspace.id] })
      return detail
    },
    refetchInterval: (q) =>
      q.state.data && IN_FLIGHT.has(q.state.data.connection.syncState) ? POLL_MS : false,
  })
}

export function useSyncConnection() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (connectionId: string) => api.syncConnection(workspace.id, connectionId),
    onSuccess: () => client.invalidateQueries(),
  })
}
