import type { BillingChangePlanDto, BillingCheckoutCreateDto, ConnectionsDto, CreateWorkspaceInviteDto, SyncUiState, UpdateDashboardLayoutDto, UpdateWorkspaceMemberDto } from '@aera/contracts'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from './api'
import { useWorkspace } from './state'

/** States in which the worker is still expected to change something soon. */
export const IN_FLIGHT: ReadonlySet<SyncUiState> = new Set(['queued', 'syncing'])
const POLL_MS = 2_000

/** All server data goes through TanStack Query; the client computes no business metrics. */
export function useEntitlements() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['entitlements', workspace.id],
    queryFn: () => api.entitlements(workspace.id),
    staleTime: 15_000,
  })
}

export function usePricing() {
  return useQuery({
    queryKey: ['pricing'],
    queryFn: () => api.pricing(),
    staleTime: 60_000,
  })
}

export function useCreateBillingCheckout() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      selection,
      idempotencyKey,
    }: {
      selection: BillingCheckoutCreateDto
      idempotencyKey: string
    }) => api.createBillingCheckout(workspace.id, selection, idempotencyKey),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['billing-summary', workspace.id] })
    },
  })
}

export function useBillingCheckoutStatus(checkoutId: string | null, enabled = true) {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['billing-checkout', workspace.id, checkoutId],
    queryFn: () => api.billingCheckoutStatus(workspace.id, checkoutId!),
    enabled: enabled && checkoutId !== null,
    refetchInterval: (query) => {
      const status = query.state.data?.status
      return status === 'PROVIDER_PENDING' || status === 'CREATED' ? 2_000 : false
    },
  })
}

export function useBillingSummary(enabled = true) {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['billing-summary', workspace.id],
    queryFn: () => api.billingSummary(workspace.id),
    enabled,
    staleTime: 10_000,
  })
}

export function useBillingPayments(enabled = true) {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['billing-payments', workspace.id],
    queryFn: () => api.billingPayments(workspace.id),
    enabled,
    staleTime: 10_000,
  })
}

export function useChangeSubscriptionPlan() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      change,
      idempotencyKey,
    }: {
      change: BillingChangePlanDto
      idempotencyKey: string
    }) => api.changeSubscriptionPlan(workspace.id, change, idempotencyKey),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['billing-summary', workspace.id] })
    },
  })
}

export function useCancelSubscription() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: () => api.cancelSubscription(workspace.id),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['billing-summary', workspace.id] }),
        client.invalidateQueries({ queryKey: ['bootstrap'] }),
        client.invalidateQueries({ queryKey: ['entitlements', workspace.id] }),
      ])
    },
  })
}

export function useResumeSubscription() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: () => api.resumeSubscription(workspace.id),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ['billing-summary', workspace.id] }),
        client.invalidateQueries({ queryKey: ['bootstrap'] }),
        client.invalidateQueries({ queryKey: ['entitlements', workspace.id] }),
      ])
    },
  })
}

export function useTeam(enabled = true) {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['team', workspace.id],
    queryFn: () => api.team(workspace.id),
    enabled,
    staleTime: 10_000,
  })
}

export function useInviteTeamMember() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: CreateWorkspaceInviteDto) => api.inviteTeamMember(workspace.id, body),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['team', workspace.id] })
    },
  })
}

export function useRevokeTeamInvite() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (inviteId: string) => api.revokeTeamInvite(workspace.id, inviteId),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['team', workspace.id] })
    },
  })
}

export function useUpdateTeamMember() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ userId, patch }: { userId: string; patch: UpdateWorkspaceMemberDto }) =>
      api.updateTeamMember(workspace.id, userId, patch),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['team', workspace.id] })
    },
  })
}

export function useRemoveTeamMember() {
  const { workspace } = useWorkspace()
  const client = useQueryClient()
  return useMutation({
    mutationFn: (userId: string) => api.removeTeamMember(workspace.id, userId),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['team', workspace.id] })
    },
  })
}

export function useOnboarding() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['onboarding', workspace.id],
    queryFn: () => api.onboarding(workspace.id),
    refetchInterval: (query) =>
      query.state.data?.currentStep === 'READY' ? false : POLL_MS,
  })
}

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

export function useDataQuality() {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['data-quality', workspace.id],
    queryFn: () => api.dataQuality(workspace.id),
  })
}

const anyInFlight = (data: ConnectionsDto | undefined) =>
  data?.connections.some((c) => IN_FLIGHT.has(c.syncState)) ?? false

export function useConnections(enabled = true) {
  const { workspace } = useWorkspace()
  return useQuery({
    queryKey: ['connections', workspace.id],
    queryFn: () => api.connections(workspace.id),
    enabled,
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
