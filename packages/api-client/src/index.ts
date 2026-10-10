import type {
  ApiErrorDto,
  BillingAccountDto,
  BillingQuoteDto,
  CheckoutDto,
  ConnectionsDto,
  DashboardDto,
  DataQualityDto,
  FunnelDto,
  HealthDto,
  InsightsDto,
  MeDto,
  PricingCatalogDto,
  RevenueDto,
  SessionDto,
  SourcesDto,
} from '@aera/contracts'

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly messageKey: string,
    readonly requestId: string | null,
  ) {
    super(`${status} ${code}`)
    this.name = 'ApiError'
  }
}

export type ApiClientOptions = {
  baseUrl: string
  /** Returns the current session token. Tokens are held in memory or the OS credential store. */
  getToken: () => string | null
  fetch?: typeof fetch
  timeoutMs?: number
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

/** Typed client over the public v1 API. Contains no business logic. */
export function createApiClient(options: ApiClientOptions) {
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis)
  const base = options.baseUrl.replace(/\/$/, '')

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('accept', 'application/json')
    if (init.body !== undefined) headers.set('content-type', 'application/json')
    const token = options.getToken()
    if (token) headers.set('authorization', `Bearer ${token}`)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000)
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
        )
      }
      return (await response.json()) as T
    } finally {
      clearTimeout(timer)
    }
  }

  const ws = (id: string) => `/workspaces/${encodeURIComponent(id)}`

  return {
    health: () => request<HealthDto>('/health'),
    demoSession: () => request<SessionDto>('/auth/demo-session', { method: 'POST', body: '{}' }),
    me: () => request<MeDto>('/me'),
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
    connections: (workspaceId: string) => request<ConnectionsDto>(`${ws(workspaceId)}/connections`),
    pricing: () => request<PricingCatalogDto>('/pricing'),
    billing: (workspaceId: string) => request<BillingAccountDto>(`${ws(workspaceId)}/billing`),
    billingPreview: (workspaceId: string, body: unknown) =>
      request<BillingQuoteDto>(`${ws(workspaceId)}/billing/preview`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    billingCheckout: (workspaceId: string, body: unknown) =>
      request<CheckoutDto>(`${ws(workspaceId)}/billing/checkout`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    billingCancel: (workspaceId: string) =>
      request<BillingAccountDto>(`${ws(workspaceId)}/billing/cancel`, {
        method: 'POST',
        body: '{}',
      }),
    billingReactivate: (workspaceId: string) =>
      request<BillingAccountDto>(`${ws(workspaceId)}/billing/reactivate`, {
        method: 'POST',
        body: '{}',
      }),
    billingStartTrial: (workspaceId: string) =>
      request<BillingAccountDto>(`${ws(workspaceId)}/billing/start-trial`, {
        method: 'POST',
        body: '{}',
      }),
    syncConnection: (workspaceId: string, connectionId: string) =>
      request<{ jobId: string; state: string }>(
        `${ws(workspaceId)}/connections/${encodeURIComponent(connectionId)}/sync`,
        {
          method: 'POST',
          body: '{}',
        },
      ),
  }
}

export type ApiClient = ReturnType<typeof createApiClient>
