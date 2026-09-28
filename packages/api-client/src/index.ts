import type {
  ActivatedSourceDto,
  ActivateRestSourceDto,
  AnalyticsQueryDto,
  AnalyticsQueryResultDto,
  AskAeraRequestDto,
  AskAeraResponseDto,
  AlertDto,
  AlertRulesDto,
  AlertsDto,
  CreateAlertRuleDto,
  UpdateAlertRuleDto,
  ApiErrorDto,
  AuthConfigDto,
  AuthSessionDto,
  BusinessGraphDto,
  ConnectionDetailDto,
  ConnectionMutationDto,
  ConnectionsDto,
  CreateInvestigationDto,
  CreateWorkspaceDto,
  DashboardLayoutResponseDto,
  DashboardDto,
  DataQualityDto,
  FunnelDto,
  HealthDto,
  InsightsDto,
  IntegrationCatalogDto,
  InvestigationDto,
  InvestigationsDto,
  LoginDto,
  MetricCatalogDto,
  OAuthStartDto,
  MappingImpactDto,
  MappingUpdatedDto,
  MeDto,
  PrivacyDeleteResultDto,
  RegisterDto,
  RetentionPolicyDto,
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
  UpdateRetentionPolicyDto,
  UpdateWorkspaceDto,
  WorkspacePrivacyExportDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'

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

  return {
    health: () => publicRequest<HealthDto>('/health'),
    authConfig: () => publicRequest<AuthConfigDto>('/auth/config'),
    register: (body: RegisterDto) => publicRequest<AuthSessionDto>('/auth/register', post(body)),
    login: (body: LoginDto) => publicRequest<AuthSessionDto>('/auth/login', post(body)),
    refresh: (refreshToken: string) =>
      publicRequest<AuthSessionDto>('/auth/refresh', post({ refreshToken })),
    logout: (refreshToken: string | null) =>
      send<void>('/auth/logout', post(refreshToken ? { refreshToken } : {}), true),
    demoSession: () => publicRequest<AuthSessionDto>('/auth/demo-session', post({})),
    me: () => request<MeDto>('/me'),
    disableAccount: () => request<void>('/me', { method: 'DELETE' }),

    createWorkspace: (body: CreateWorkspaceDto) =>
      request<WorkspaceSummaryDto>('/workspaces', post(body)),
    updateWorkspace: (workspaceId: string, body: UpdateWorkspaceDto) =>
      request<WorkspaceSummaryDto>(ws(workspaceId), {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    retentionPolicy: (workspaceId: string) =>
      request<RetentionPolicyDto>(`${ws(workspaceId)}/privacy/retention`),
    updateRetentionPolicy: (workspaceId: string, body: UpdateRetentionPolicyDto) =>
      request<RetentionPolicyDto>(`${ws(workspaceId)}/privacy/retention`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    privacyExport: (workspaceId: string) =>
      request<WorkspacePrivacyExportDto>(`${ws(workspaceId)}/privacy/export`),
    deleteProviderData: (workspaceId: string) =>
      request<PrivacyDeleteResultDto>(
        `${ws(workspaceId)}/privacy/delete-provider-data`,
        post({ confirmation: 'DELETE_PROVIDER_DATA' }),
      ),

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
    insights: (workspaceId: string, p: PeriodQuery = {}) =>
      request<InsightsDto>(`${ws(workspaceId)}/insights${query(p)}`),
    dataQuality: (workspaceId: string) =>
      request<DataQualityDto>(`${ws(workspaceId)}/data-quality`),
    integrationCatalog: () => request<IntegrationCatalogDto>('/integrations/catalog'),
    metricCatalog: () => request<MetricCatalogDto>('/metrics/catalog'),
    analyticsQuery: (workspaceId: string, query: AnalyticsQueryDto) =>
      request<AnalyticsQueryResultDto>(`${ws(workspaceId)}/analytics/query`, post(query)),
    askAera: (workspaceId: string, body: AskAeraRequestDto) =>
      request<AskAeraResponseDto>(`${ws(workspaceId)}/ask`, post(body)),
    businessGraph: (workspaceId: string) =>
      request<BusinessGraphDto>(`${ws(workspaceId)}/business-graph`),
    investigations: (workspaceId: string) =>
      request<InvestigationsDto>(`${ws(workspaceId)}/investigations`),
    investigation: (workspaceId: string, investigationId: string) =>
      request<InvestigationDto>(
        `${ws(workspaceId)}/investigations/${encodeURIComponent(investigationId)}`,
      ),
    createInvestigation: (workspaceId: string, body: CreateInvestigationDto) =>
      request<InvestigationDto>(`${ws(workspaceId)}/investigations`, post(body)),
    alertRules: (workspaceId: string) => request<AlertRulesDto>(`${ws(workspaceId)}/alert-rules`),
    createAlertRule: (workspaceId: string, body: CreateAlertRuleDto) =>
      request<AlertRulesDto>(`${ws(workspaceId)}/alert-rules`, post(body)),
    updateAlertRule: (workspaceId: string, ruleId: string, body: UpdateAlertRuleDto) =>
      request<AlertRulesDto>(`${ws(workspaceId)}/alert-rules/${encodeURIComponent(ruleId)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    alerts: (workspaceId: string) => request<AlertsDto>(`${ws(workspaceId)}/alerts`),
    evaluateAlerts: (workspaceId: string, p: PeriodQuery = {}) =>
      request<AlertsDto>(`${ws(workspaceId)}/alerts/evaluate${query(p)}`, post({})),
    acknowledgeAlert: (workspaceId: string, alertId: string) =>
      request<AlertDto>(
        `${ws(workspaceId)}/alerts/${encodeURIComponent(alertId)}/acknowledge`,
        post({}),
      ),
    resolveAlert: (workspaceId: string, alertId: string) =>
      request<AlertDto>(
        `${ws(workspaceId)}/alerts/${encodeURIComponent(alertId)}/resolve`,
        post({}),
      ),
    startIntegrationOAuth: (workspaceId: string, providerKey: string) =>
      request<OAuthStartDto>(
        `${ws(workspaceId)}/integrations/${encodeURIComponent(providerKey)}/oauth/start`,
        post({}),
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
