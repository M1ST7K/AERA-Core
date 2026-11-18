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
  AnalyticsAnnotationsDto,
  AnalyticsDimensionsDto,
  AnalyticsRecordsDto,
  AnalyticsViewDto,
  AnalyticsViewResponseDto,
  AnalyticsViewsDto,
  KpiPreferenceDto,
  LoginDto,
  MappingImpactDto,
  MappingUpdatedDto,
  MeDto,
  OAuthCompleteRequestDto,
  OAuthProviderIdDto,
  OAuthProvidersDto,
  OAuthStartDto,
  OAuthStartRequestDto,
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
  UpdateKpiPreferenceDto,
  UpdateMainRevenueSourceDto,
  RevenueSourcesDto,
  UpdateMappingDto,
  UpdateRestSourceDto,
  UpdateWorkspaceDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import type { WorkspaceEntitlementsDto } from '@aera/contracts/entitlements'
import type {
  GoogleAnalyticsDiscoveryDto,
  GoogleAnalyticsOAuthStatusDto,
  GoogleAnalyticsSelectRequestDto,
  GoogleAnalyticsSelectedDto,
} from '@aera/contracts/google-analytics'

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

export type PeriodQuery = {
  from?: string
  to?: string
  days?: number
  connectionId?: string
  channel?: string
  funnelKey?: string
  ownerId?: string
  teamId?: string
}

function query(params: PeriodQuery): string {
  const search = new URLSearchParams()
  if (params.from) search.set('from', params.from)
  if (params.to) search.set('to', params.to)
  if (params.days !== undefined) search.set('days', String(params.days))
  if (params.connectionId) search.set('connectionId', params.connectionId)
  if (params.channel) search.set('channel', params.channel)
  if (params.funnelKey) search.set('funnelKey', params.funnelKey)
  if (params.ownerId) search.set('ownerId', params.ownerId)
  if (params.teamId) search.set('teamId', params.teamId)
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

    dashboardLayout: (workspaceId: string) =>
      request<DashboardLayoutResponseDto>(`${ws(workspaceId)}/dashboard-layouts/overview`),
    updateDashboardLayout: (workspaceId: string, body: UpdateDashboardLayoutDto) =>
      request<DashboardLayoutResponseDto>(`${ws(workspaceId)}/dashboard-layouts/overview`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    kpiPreference: (workspaceId: string, p: PeriodQuery = {}) =>
      request<KpiPreferenceDto>(`${ws(workspaceId)}/kpi-preference${query(p)}`),
    updateKpiPreference: (workspaceId: string, body: UpdateKpiPreferenceDto) =>
      request<KpiPreferenceDto>(`${ws(workspaceId)}/kpi-preference`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    resetKpiPreference: (workspaceId: string) =>
      request<KpiPreferenceDto>(`${ws(workspaceId)}/kpi-preference`, { method: 'DELETE' }),
    dashboard: (workspaceId: string, p: PeriodQuery = {}) =>
      request<DashboardDto>(`${ws(workspaceId)}/dashboard${query(p)}`),
    funnel: (workspaceId: string, p: PeriodQuery = {}) =>
      request<FunnelDto>(`${ws(workspaceId)}/funnel${query(p)}`),
    sources: (workspaceId: string, p: PeriodQuery = {}) =>
      request<SourcesDto>(`${ws(workspaceId)}/sources${query(p)}`),
    revenueSources: (workspaceId: string, p: PeriodQuery = {}) =>
      request<RevenueSourcesDto>(`${ws(workspaceId)}/revenue-sources${query(p)}`),
    setMainRevenueSource: (workspaceId: string, body: UpdateMainRevenueSourceDto) =>
      request<RevenueSourcesDto>(`${ws(workspaceId)}/revenue-sources/main`, {
        method: 'PUT',
        body: JSON.stringify(body),
      }),
    revenue: (workspaceId: string, p: PeriodQuery = {}) =>
      request<RevenueDto>(`${ws(workspaceId)}/revenue${query(p)}`),
    insights: (workspaceId: string, p: PeriodQuery = {}) =>
      request<InsightsDto>(`${ws(workspaceId)}/insights${query(p)}`),
    dataQuality: (workspaceId: string, p: PeriodQuery = {}) =>
      request<DataQualityDto>(`${ws(workspaceId)}/data-quality${query(p)}`),
    analyticsDimensions: (workspaceId: string, p: PeriodQuery = {}) =>
      request<AnalyticsDimensionsDto>(`${ws(workspaceId)}/analytics/dimensions${query(p)}`),
    analyticsViews: (workspaceId: string, p: PeriodQuery = {}) =>
      request<AnalyticsViewsDto>(`${ws(workspaceId)}/analytics/views${query(p)}`),
    analyticsView: (workspaceId: string, viewId: string) =>
      request<AnalyticsViewDto>(`${ws(workspaceId)}/analytics/views/${encodeURIComponent(viewId)}`),
    defaultAnalyticsView: (workspaceId: string) =>
      request<AnalyticsViewResponseDto>(`${ws(workspaceId)}/analytics/views/default`),
    createAnalyticsView: (workspaceId: string, body: Record<string, unknown>) =>
      request<AnalyticsViewDto>(`${ws(workspaceId)}/analytics/views`, post(body)),
    updateAnalyticsView: (workspaceId: string, viewId: string, body: Record<string, unknown>) =>
      request<AnalyticsViewDto>(
        `${ws(workspaceId)}/analytics/views/${encodeURIComponent(viewId)}`,
        {
          method: 'PATCH',
          body: JSON.stringify(body),
        },
      ),
    analyticsAnnotations: (workspaceId: string, p: PeriodQuery = {}) =>
      request<AnalyticsAnnotationsDto>(`${ws(workspaceId)}/analytics/annotations${query(p)}`),
    createAnalyticsAnnotation: (workspaceId: string, body: Record<string, unknown>) =>
      request<AnalyticsAnnotationsDto['annotations'][number]>(
        `${ws(workspaceId)}/analytics/annotations`,
        post(body),
      ),
    analyticsRecords: (workspaceId: string, metricKey: string, p: PeriodQuery = {}) =>
      request<AnalyticsRecordsDto>(
        `${ws(workspaceId)}/analytics/metrics/${encodeURIComponent(metricKey)}/records${query(p)}`,
      ),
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
    oauthProviders: () => request<OAuthProvidersDto>('/oauth/providers'),
    startOAuthSource: (
      workspaceId: string,
      provider: OAuthProviderIdDto,
      body: OAuthStartRequestDto = {},
    ) =>
      request<OAuthStartDto>(
        `${ws(workspaceId)}/sources/oauth/${encodeURIComponent(provider)}/start`,
        post(body),
      ),
    googleAnalyticsOAuthStatus: (workspaceId: string, nonce: string) =>
      request<GoogleAnalyticsOAuthStatusDto>(
        `${ws(workspaceId)}/sources/oauth/google-analytics/status/${encodeURIComponent(nonce)}`,
      ),
    discoverGoogleAnalytics: (body: OAuthCompleteRequestDto) =>
      request<GoogleAnalyticsDiscoveryDto>('/sources/oauth/google-analytics/discover', post(body)),
    selectGoogleAnalytics: (body: GoogleAnalyticsSelectRequestDto) =>
      request<GoogleAnalyticsSelectedDto>('/sources/oauth/google-analytics/select', post(body)),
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
