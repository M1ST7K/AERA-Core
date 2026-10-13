import type {
  ActivatedPresetSourceDto,
  ConnectorPresetsDto,
  CreatePresetSourceDto,
  ActivatedSourceDto,
  ActivateRestSourceDto,
  ApiErrorDto,
  AuthConfigDto,
  AuthSessionDto,
  BootstrapDto,
  ConnectionDetailDto,
  ConnectionMutationDto,
  ConnectionsDto,
  CreateWorkspaceDto,
  DashboardLayoutResponseDto,
  DashboardDto,
  DataQualityDto,
  FunnelDto,
  HealthDto,
  InsightsDto,
  LoginDto,
  MappingImpactDto,
  MappingUpdatedDto,
  MeDto,
  RegisterDto,
  RestDraftDto,
  RestSampleRequestDto,
  RestSampleResultDto,
  RestTestRequestDto,
  RestTestResultDto,
  RestValidationDto,
  RevenueDto,
  RotateRestCredentialsDto,
  SourcesDto,
  UpdateDashboardLayoutDto,
  UpdateMappingDto,
  UpdateRestSourceDto,
  UpdateWorkspaceDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import type {
  BillingCenterDto,
  BillingCheckoutRequestDto,
  BillingCheckoutResponseDto,
  BillingSubscriptionLifecycleDto,
} from '@aera/contracts/billing'
import type { WorkspaceEntitlementsDto } from '@aera/contracts/entitlements'
import type {
  CreateInvestigationDto,
  InvestigationDto,
  InvestigationMutationDto,
  InvestigationMutationResponseDto,
  InvestigationsDto,
  InvestigationTimelineAppendDto,
} from '@aera/contracts/investigations'
import type { MarketingDto } from '@aera/contracts/marketing'
import type { SignalsDto } from '@aera/contracts/signals'
import type { TeamDto } from '@aera/contracts/team'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly messageKey: string,
    readonly requestId: string | null,
    readonly fields: Record<string, string> = {},
  ) {
    super(`${status} ${code}`)
    this.name = 'ApiError'
  }
}

export type ApiClientOptions = {
  baseUrl: string
  /** Returns the current access token. It lives in memory only. */
  getToken: () => string | null
  /**
   * Called once when an authenticated request fails with 401. Resolve true after refreshing
   * the session to retry the request once; false to surface the error.
   */
  onUnauthorized?: (error: ApiError) => Promise<boolean>
  fetch?: typeof fetch
  timeoutMs?: number
  client?: string
}

export type PeriodQuery = { from?: string; to?: string; days?: number }

function query(params: PeriodQuery): string {
  const search = new URLSearchParams()
  if (params.from) search.set('from', params.from)
  if (params.to) search.set('to', params.to)
  if (params.days !== undefined) search.set('days', String(params.days))
  const s = search.toString()
  return s ? `?${s}` : ''
}

/** Typed client over the public v1 API. Contains no business logic and no provider calls. */
export function createApiClient(options: ApiClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const base = options.baseUrl.replace(/\/$/, '')

  async function send<T>(path: string, init: RequestInit, authenticated: boolean): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('accept', 'application/json')
    if (options.client) headers.set('x-aera-client', options.client)
    if (init.body !== undefined) headers.set('content-type', 'application/json')
    const token = authenticated ? options.getToken() : null
    if (token) headers.set('authorization', `Bearer ${token}`)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000)
    try {
      const response = await doFetch(`${base}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      })
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as ApiErrorDto | null
        throw new ApiError(
          response.status,
          body?.error.code ?? 'HTTP_ERROR',
          body?.error.messageKey ?? 'errors.generic',
          body?.error.requestId ?? null,
          body?.error.fields ?? {},
        )
      }
      if (response.status === 204) return undefined as T
      return (await response.json()) as T
    } finally {
      clearTimeout(timer)
    }
  }

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    try {
      return await send<T>(path, init, true)
    } catch (error) {
      if (
        error instanceof ApiError &&
        error.status === 401 &&
        options.onUnauthorized &&
        (await options.onUnauthorized(error))
      )
        return send<T>(path, init, true)
      throw error
    }
  }

  const publicRequest = <T>(path: string, init: RequestInit = {}) => send<T>(path, init, false)
  const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) })
  const ws = (id: string) => `/workspaces/${encodeURIComponent(id)}`
  const conn = (workspaceId: string, connectionId: string) =>
    `${ws(workspaceId)}/connections/${encodeURIComponent(connectionId)}`
  const investigation = (workspaceId: string, investigationId: string) =>
    `${ws(workspaceId)}/investigations/${encodeURIComponent(investigationId)}`
  const mutation = (method: 'POST' | 'PATCH', body: unknown, idempotencyKey: string): RequestInit => ({
    method,
    headers: { 'x-aera-idempotency-key': idempotencyKey },
    body: JSON.stringify(body),
  })

  return {
    health: () => publicRequest<HealthDto>('/health'),
    authConfig: () => publicRequest<AuthConfigDto>('/auth/config'),
    register: (body: RegisterDto) => publicRequest<AuthSessionDto>('/auth/register', post(body)),
    login: (body: LoginDto) => publicRequest<AuthSessionDto>('/auth/login', post(body)),
    refresh: (refreshToken: string) =>
      publicRequest<AuthSessionDto>('/auth/refresh', post({ refreshToken })),
    resendEmailVerification: (email: string) =>
      publicRequest<{ accepted: true }>('/auth/email-verification/resend', post({ email })),
    logout: (refreshToken: string | null) =>
      send<void>('/auth/logout', post(refreshToken ? { refreshToken } : {}), true),
    demoSession: () => publicRequest<AuthSessionDto>('/auth/demo-session', post({})),
    bootstrap: (workspaceId?: string) =>
      request<BootstrapDto>(
        workspaceId ? `/bootstrap?workspaceId=${encodeURIComponent(workspaceId)}` : '/bootstrap',
      ),
    me: () => request<MeDto>('/me'),
    disableAccount: () => request<void>('/me', { method: 'DELETE' }),

    createWorkspace: (body: CreateWorkspaceDto) =>
      request<WorkspaceSummaryDto>('/workspaces', post(body)),
    updateWorkspace: (workspaceId: string, body: UpdateWorkspaceDto) =>
      request<WorkspaceSummaryDto>(ws(workspaceId), {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    workspaceEntitlements: (workspaceId: string) =>
      request<WorkspaceEntitlementsDto>(`${ws(workspaceId)}/entitlements`),
    workspaceTeam: (workspaceId: string) => request<TeamDto>(`${ws(workspaceId)}/team`),
    billingCenter: (workspaceId: string) =>
      request<BillingCenterDto>(`${ws(workspaceId)}/billing`),
    createBillingCheckout: (
      workspaceId: string,
      body: BillingCheckoutRequestDto,
      idempotencyKey: string,
    ) =>
      request<BillingCheckoutResponseDto>(`${ws(workspaceId)}/billing/checkout`, {
        method: 'POST',
        headers: { 'x-aera-idempotency-key': idempotencyKey },
        body: JSON.stringify(body),
      }),
    cancelBillingSubscription: (workspaceId: string) =>
      request<BillingSubscriptionLifecycleDto>(`${ws(workspaceId)}/billing/subscription/cancel`, {
        method: 'POST',
      }),
    resumeBillingSubscription: (workspaceId: string) =>
      request<BillingSubscriptionLifecycleDto>(`${ws(workspaceId)}/billing/subscription/resume`, {
        method: 'POST',
      }),

    dashboardLayout: (workspaceId: string) =>
      request<DashboardLayoutResponseDto>(`${ws(workspaceId)}/dashboard-layouts/overview`),
    updateDashboardLayout: (workspaceId: string, body: UpdateDashboardLayoutDto) =>
      request<DashboardLayoutResponseDto>(`${ws(workspaceId)}/dashboard-layouts/overview`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    dashboard: (workspaceId: string, p: PeriodQuery = {}) =>
      request<DashboardDto>(`${ws(workspaceId)}/dashboard${query(p)}`),
    funnel: (workspaceId: string, p: PeriodQuery = {}) =>
      request<FunnelDto>(`${ws(workspaceId)}/funnel${query(p)}`),
    sources: (workspaceId: string, p: PeriodQuery = {}) =>
      request<SourcesDto>(`${ws(workspaceId)}/sources${query(p)}`),
    revenue: (workspaceId: string, p: PeriodQuery = {}) =>
      request<RevenueDto>(`${ws(workspaceId)}/revenue${query(p)}`),
    marketing: (workspaceId: string, p: PeriodQuery = {}) =>
      request<MarketingDto>(`${ws(workspaceId)}/marketing${query(p)}`),
    insights: (workspaceId: string, p: PeriodQuery = {}) =>
      request<InsightsDto>(`${ws(workspaceId)}/insights${query(p)}`),
    signals: (workspaceId: string, p: PeriodQuery = {}) =>
      request<SignalsDto>(`${ws(workspaceId)}/signals${query(p)}`),
    investigations: (workspaceId: string) =>
      request<InvestigationsDto>(`${ws(workspaceId)}/investigations`),
    investigation: (workspaceId: string, investigationId: string) =>
      request<InvestigationDto>(investigation(workspaceId, investigationId)),
    createInvestigation: (
      workspaceId: string,
      body: CreateInvestigationDto,
      idempotencyKey: string,
    ) =>
      request<InvestigationMutationResponseDto>(
        `${ws(workspaceId)}/investigations`,
        mutation('POST', body, idempotencyKey),
      ),
    mutateInvestigation: (
      workspaceId: string,
      investigationId: string,
      body: InvestigationMutationDto,
      idempotencyKey: string,
    ) =>
      request<InvestigationMutationResponseDto>(
        investigation(workspaceId, investigationId),
        mutation('PATCH', body, idempotencyKey),
      ),
    appendInvestigationTimeline: (
      workspaceId: string,
      investigationId: string,
      body: InvestigationTimelineAppendDto,
      idempotencyKey: string,
    ) =>
      request<InvestigationMutationResponseDto>(
        `${investigation(workspaceId, investigationId)}/timeline`,
        mutation('POST', body, idempotencyKey),
      ),
    dataQuality: (workspaceId: string) =>
      request<DataQualityDto>(`${ws(workspaceId)}/data-quality`),
    connections: (workspaceId: string) => request<ConnectionsDto>(`${ws(workspaceId)}/connections`),
    connection: (workspaceId: string, connectionId: string) =>
      request<ConnectionDetailDto>(conn(workspaceId, connectionId)),
    syncConnection: (workspaceId: string, connectionId: string) =>
      request<{ jobId: string; state: string }>(
        `${conn(workspaceId, connectionId)}/sync`,
        post({}),
      ),
    rotateRestCredentials: (
      workspaceId: string,
      connectionId: string,
      body: RotateRestCredentialsDto,
    ) =>
      request<ConnectionMutationDto>(`${conn(workspaceId, connectionId)}/credentials`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    updateRestSource: (workspaceId: string, connectionId: string, body: UpdateRestSourceDto) =>
      request<ConnectionMutationDto>(`${conn(workspaceId, connectionId)}/config`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    recoverConnection: (workspaceId: string, connectionId: string) =>
      request<ConnectionMutationDto>(`${conn(workspaceId, connectionId)}/recover`, post({})),
    disconnectConnection: (workspaceId: string, connectionId: string) =>
      request<void>(conn(workspaceId, connectionId), { method: 'DELETE' }),

    connectorPresets: (locale: 'ru' | 'en' = 'ru') =>
      request<ConnectorPresetsDto>(`/connector-presets?locale=${locale}`),
    createPresetSource: (workspaceId: string, presetId: string, body: CreatePresetSourceDto) =>
      request<ActivatedPresetSourceDto>(
        `${ws(workspaceId)}/sources/presets/${encodeURIComponent(presetId)}`,
        post(body),
      ),
    testRestSource: (workspaceId: string, body: RestTestRequestDto) =>
      request<RestTestResultDto>(`${ws(workspaceId)}/sources/rest/test`, post(body)),
    sampleRestSource: (workspaceId: string, body: RestSampleRequestDto) =>
      request<RestSampleResultDto>(`${ws(workspaceId)}/sources/rest/sample`, post(body)),
    validateRestSource: (workspaceId: string, body: RestDraftDto) =>
      request<RestValidationDto>(`${ws(workspaceId)}/sources/rest/validate`, post(body)),
    activateRestSource: (workspaceId: string, body: ActivateRestSourceDto) =>
      request<ActivatedSourceDto>(`${ws(workspaceId)}/sources/rest`, post(body)),
    previewMapping: (
      workspaceId: string,
      connectionId: string,
      body: Pick<UpdateMappingDto, 'fieldMaps' | 'statusMaps'>,
    ) =>
      request<MappingImpactDto>(`${conn(workspaceId, connectionId)}/mapping/preview`, post(body)),
    updateMapping: (workspaceId: string, connectionId: string, body: UpdateMappingDto) =>
      request<MappingUpdatedDto>(`${conn(workspaceId, connectionId)}/mapping`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
  }
}

export type ApiClient = ReturnType<typeof createApiClient>
