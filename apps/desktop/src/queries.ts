import type {
  AlertDto,
  AskAeraRequestDto,
  ConnectionsDto,
  InsightDto,
  SyncUiState,
  UpdateDashboardLayoutDto,
} from '@aera/contracts'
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

export function useAlerts() {
  const { workspace, days } = useWorkspace()
  return useQuery({
    queryKey: ['alerts', workspace.id, days],
    queryFn: () => api.evaluateAlerts(workspace.id, { days }),
  })
}

export function useAcknowledgeAlert() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (alert: AlertDto) => api.acknowledgeAlert(workspace.id, alert.id),
    onSuccess: () => client.invalidateQueries({ queryKey: ['alerts', workspace.id] }),
  })
}

export function useResolveAlert() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (alert: AlertDto) => api.resolveAlert(workspace.id, alert.id),
    onSuccess: () => client.invalidateQueries({ queryKey: ['alerts', workspace.id] }),
  })
}

export function useAskAera() {
  const { workspace, days } = useWorkspace()
  return useMutation({
    mutationFn: (question: string) =>
      api.askAera(workspace.id, { question, days } as AskAeraRequestDto),
  })
}

export function useCreateInvestigation() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (insight: InsightDto) =>
      api.createInvestigation(workspace.id, {
        insightId: insight.id,
        period: insight.period,
      }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['investigations', workspace.id] }),
  })
}

export function useInvestigations() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['investigations', workspace.id],
    queryFn: () => api.investigations(workspace.id),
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

export function useIntegrationCatalog() {
  return useQuery({
    queryKey: ['integration-catalog'],
    queryFn: () => api.integrationCatalog(),
    staleTime: 60_000,
  })
}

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
