import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from './api'
import { useWorkspace } from './state'

/** All server data goes through TanStack Query; the client computes no business metrics. */
export function useDashboard() {
  const { workspace, days } = useWorkspace()
  return useQuery({
    queryKey: ['dashboard', workspace.id, days],
    queryFn: () => api.dashboard(workspace.id, { days }),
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

export function useConnections() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['connections', workspace.id],
    queryFn: () => api.connections(workspace.id),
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

export function usePricing() {
  return useQuery({ queryKey: ['pricing'], queryFn: () => api.pricing() })
}

export function useBilling() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['billing', workspace.id],
    queryFn: () => api.billing(workspace.id),
  })
}

export function useCheckout() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: unknown) => api.billingCheckout(workspace.id, body),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['billing'] }),
  })
}

export function useBillingCancel() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: () => api.billingCancel(workspace.id),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['billing'] }),
  })
}

export function useBillingReactivate() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: () => api.billingReactivate(workspace.id),
    onSuccess: () => void client.invalidateQueries({ queryKey: ['billing'] }),
  })
}
