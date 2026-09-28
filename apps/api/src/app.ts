import { randomUUID, timingSafeEqual } from 'node:crypto'
import { generateGroundedNarrative, type AiGateway, type GroundedNarrativeInput } from '@aera/ai'
import {
  AuthError,
  normalizeEmail,
  type AuthService,
  type AuthUser,
  type IssuedSession,
} from '@aera/auth'
import { parseTrackingEvent, type TrackingEvent } from '@aera/connector-aera-tracking'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from '@aera/connector-rest'
import { ConnectorError } from '@aera/connector-sdk'
import type {
  AiNarrativeDto,
  AskAeraResponseDto,
  AlertDto,
  AlertRulesDto,
  AlertsDto,
  AnalyticsQueryResultDto,
  ApiErrorDto,
  BusinessGraphDto,
  AuthConfigDto,
  AuthSessionDto,
  ConnectionsDto,
  CreateAlertRuleDto,
  CreateInvestigationDto,
  UpdateAlertRuleDto,
  DashboardLayoutResponseDto,
  DashboardDto,
  DataQualityDto,
  FunnelDto,
  HealthDto,
  InsightsDto,
  IntegrationCatalogDto,
  InvestigationDto,
  InvestigationsDto,
  MeDto,
  MetricCatalogDto,
  OAuthCallbackDto,
  OAuthStartDto,
  PrivacyDeleteResultDto,
  RetentionPolicyDto,
  UpdateRetentionPolicyDto,
  WorkspacePrivacyExportDto,
  RevenueDto,
  SourcesDto,
  TrackingAcceptedDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import {
  ALERT_KINDS,
  ALERT_SEVERITIES,
  NOTIFICATION_CHANNELS,
  BUSINESS_GRAPH_RELATIONS,
  defaultInAppAlertRule,
  defaultRetentionPolicy,
  EntitlementError,
  isRetentionDays,
  isValidExpectedBusinessSources,
  MVP_ENTITLEMENTS,
  roleAllows,
  type AlertKind,
  type AlertSeverity,
  type NotificationDestination,
  type Workspace,
  type WorkspaceRole,
} from '@aera/domain'
import { enqueueSyncJob, type TenantStore, type WorkspaceRepository } from '@aera/ingestion'
import { integrationCatalog, type IntegrationRuntime } from '@aera/integration-runtime'
import { metricDefinitions } from '@aera/metrics'
import {
  AnalyticsQueryError,
  alertsForInsights,
  analyzeWorkspace,
  buildInvestigation,
  planAskAera,
  queryAnalytics,
  selectHomeKpis,
  type WorkspaceAnalysis,
} from '@aera/semantic-layer'
import { spanIdFromRequestId, traceIdFromRequestId, type TelemetryRegistry } from '@aera/telemetry'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import {
  bearer,
  clientLabel,
  HttpError,
  httpErrorFromAuth,
  jsonObject,
  stringField,
  type Env,
} from './http'
import { generateOverviewDashboardLayout, parseOverviewDashboardLayout } from './dashboard-layout'
import { naturalPeriodQuery, parsePeriods, PeriodError } from './period'
import {
  connectionDto,
  dataQualityDto,
  insightDtos,
  latestJobs,
  metricsDto,
  sourceRowDto,
  workspaceSummary,
} from './present'
import { RateLimiter } from './rate-limit'
import { registerSourceRoutes } from './sources'

export const API_BUILD_VERSION = '0.1.0'

const FUNNEL_METRICS = [
  'sessions',
  'new_intents',
  'leads',
  'qualified_leads',
  'committed_outcomes',
  'completed_outcomes',
  'cancelled_outcomes',
  'lead_to_committed_rate',
  'committed_to_completed_rate',
  'lead_to_completed_rate',
  'cancellation_rate',
] as const

const REVENUE_METRICS = [
  'verified_paid_revenue',
  'refunded_revenue',
  'net_verified_revenue',
  'expected_revenue',
  'committed_revenue',
  'attributed_verified_revenue',
  'avg_verified_revenue_per_completed',
  'repeat_customer_rate',
  'customers',
] as const

const SUMMARY_METRICS = [
  'customers',
  'new_intents',
  'completed_outcomes',
  'lead_to_completed_rate',
  'expected_revenue',
  'verified_paid_revenue',
  'repeat_customer_rate',
  'revenue_attribution_coverage',
] as const
/** Shown whenever a business source exists, so the revenue separation is always explicit. */
const ALWAYS_SHOWN = new Set<string>(['expected_revenue', 'verified_paid_revenue'])

const MAX_TRACKING_EVENTS = 50

function alertKindsField(body: Record<string, unknown>, optional = false): AlertKind[] | undefined {
  const value = body['kinds']
  if (value === undefined && optional) return undefined
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some(
      (kind) =>
        typeof kind !== 'string' || !ALERT_KINDS.includes(kind as (typeof ALERT_KINDS)[number]),
    )
  )
    throw new HttpError(422, 'ALERT_KINDS_INVALID', 'errors.validation', { kinds: 'INVALID' })
  return [...new Set(value)] as AlertKind[]
}

function alertSeverityField(
  body: Record<string, unknown>,
  optional = false,
): AlertSeverity | undefined {
  const value = body['minimumSeverity']
  if (value === undefined && optional) return undefined
  if (
    typeof value !== 'string' ||
    !ALERT_SEVERITIES.includes(value as (typeof ALERT_SEVERITIES)[number])
  )
    throw new HttpError(422, 'ALERT_SEVERITY_INVALID', 'errors.validation', {
      minimumSeverity: 'INVALID',
    })
  return value as AlertSeverity
}

function alertDestinationsField(
  body: Record<string, unknown>,
  optional = false,
): NotificationDestination[] | undefined {
  const value = body['destinations']
  if (value === undefined && optional) return undefined
  if (!Array.isArray(value) || value.length === 0)
    throw new HttpError(422, 'ALERT_DESTINATIONS_INVALID', 'errors.validation', {
      destinations: 'INVALID',
    })
  const destinations = value.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new HttpError(422, 'ALERT_DESTINATIONS_INVALID', 'errors.validation')
    const row = item as Record<string, unknown>
    const channel = row['channel']
    const id = row['id']
    const label = row['label']
    const enabled = row['enabled']
    const configRef = row['configRef']
    if (
      typeof id !== 'string' ||
      id.length < 1 ||
      id.length > 120 ||
      typeof label !== 'string' ||
      label.length < 1 ||
      label.length > 120 ||
      typeof enabled !== 'boolean' ||
      typeof channel !== 'string' ||
      !NOTIFICATION_CHANNELS.includes(channel as (typeof NOTIFICATION_CHANNELS)[number]) ||
      (configRef !== null && configRef !== undefined && typeof configRef !== 'string') ||
      (channel === 'in_app' && configRef !== null && configRef !== undefined)
    )
      throw new HttpError(422, 'ALERT_DESTINATIONS_INVALID', 'errors.validation', {
        [`destinations.${index}`]: 'INVALID',
      })
    return {
      id,
      channel: channel as NotificationDestination['channel'],
      label,
      enabled,
      configRef: typeof configRef === 'string' ? configRef : null,
    }
  })
  if (new Set(destinations.map((destination) => destination.id)).size !== destinations.length)
    throw new HttpError(422, 'ALERT_DESTINATIONS_DUPLICATE', 'errors.validation', {
      destinations: 'DUPLICATE_ID',
    })
  return destinations
}

function selfTestOrders(at: Date) {
  const anchor = new Date(at)
  anchor.setUTCHours(12, 0, 0, 0)
  const daysAgo = (days: number) =>
    new Date(anchor.getTime() - days * 24 * 60 * 60 * 1000).toISOString()

  return [
    {
      id: 'aera-order-001',
      order_number: 'AERA-1001',
      amount: 12990,
      currency: 'RUB',
      status: 'completed',
      customer_id: 'aera-customer-001',
      customer_label: 'Synthetic Customer 01',
      created_at: daysAgo(8),
      updated_at: daysAgo(7),
      synthetic: true,
    },
    {
      id: 'aera-order-002',
      order_number: 'AERA-1002',
      amount: 7490,
      currency: 'RUB',
      status: 'completed',
      customer_id: 'aera-customer-002',
      customer_label: 'Synthetic Customer 02',
      created_at: daysAgo(7),
      updated_at: daysAgo(6),
      synthetic: true,
    },
    {
      id: 'aera-order-003',
      order_number: 'AERA-1003',
      amount: 21900,
      currency: 'RUB',
      status: 'committed',
      customer_id: 'aera-customer-003',
      customer_label: 'Synthetic Customer 03',
      created_at: daysAgo(6),
      updated_at: daysAgo(3),
      synthetic: true,
    },
    {
      id: 'aera-order-004',
      order_number: 'AERA-1004',
      amount: 4990,
      currency: 'RUB',
      status: 'cancelled',
      customer_id: 'aera-customer-004',
      customer_label: 'Synthetic Customer 04',
      created_at: daysAgo(5),
      updated_at: daysAgo(4),
      synthetic: true,
    },
    {
      id: 'aera-order-005',
      order_number: 'AERA-1005',
      amount: 15900,
      currency: 'RUB',
      status: 'completed',
      customer_id: 'aera-customer-005',
      customer_label: 'Synthetic Customer 05',
      created_at: daysAgo(4),
      updated_at: daysAgo(2),
      synthetic: true,
    },
    {
      id: 'aera-order-006',
      order_number: 'AERA-1006',
      amount: 9900,
      currency: 'RUB',
      status: 'created',
      customer_id: 'aera-customer-006',
      customer_label: 'Synthetic Customer 06',
      created_at: daysAgo(3),
      updated_at: daysAgo(3),
      synthetic: true,
    },
    {
      id: 'aera-order-007',
      order_number: 'AERA-1007',
      amount: 34900,
      currency: 'RUB',
      status: 'committed',
      customer_id: 'aera-customer-007',
      customer_label: 'Synthetic Customer 07',
      created_at: daysAgo(2),
      updated_at: daysAgo(1),
      synthetic: true,
    },
    {
      id: 'aera-order-008',
      order_number: 'AERA-1008',
      amount: 18900,
      currency: 'RUB',
      status: 'completed',
      customer_id: 'aera-customer-008',
      customer_label: 'Synthetic Customer 08',
      created_at: daysAgo(1),
      updated_at: daysAgo(0),
      synthetic: true,
    },
  ]
}

function selfTestOperationalSignals(at: Date) {
  const anchor = new Date(at)
  anchor.setUTCHours(12, 0, 0, 0)
  const hoursAgo = (hours: number) =>
    new Date(anchor.getTime() - hours * 60 * 60 * 1000).toISOString()
  return [
    {
      id: 'aera-signal-001',
      value: 112,
      baseline: 100,
      change_ratio: 0.12,
      service: 'payments',
      environment: 'production',
      severity: 'info',
      started_at: hoursAgo(48),
      ended_at: hoursAgo(47),
      synthetic: true,
    },
    {
      id: 'aera-signal-002',
      value: 438,
      baseline: 100,
      change_ratio: 3.38,
      service: 'payments',
      environment: 'production',
      severity: 'critical',
      started_at: hoursAgo(24),
      ended_at: hoursAgo(22),
      synthetic: true,
    },
    {
      id: 'aera-signal-003',
      value: 126,
      baseline: 100,
      change_ratio: 0.26,
      service: 'payments',
      environment: 'production',
      severity: 'warning',
      started_at: hoursAgo(2),
      ended_at: hoursAgo(1),
      synthetic: true,
    },
  ]
}

export type ApiOptions = {
  runtime: IntegrationRuntime
  auth: AuthService
  /** Exact deployed Git commit when supplied by the release image. */
  buildSha?: string
  /**
   * Maps a public tracking site key to the tracking connection that owns it. Unknown keys are
   * rejected and a site with an empty allowlist accepts no origin, so an empty map (production
   * until persistent site configuration exists) keeps tracking intake closed.
   */
  trackingSites: ReadonlyMap<
    string,
    { workspaceId: string; connectionId: string; allowedOrigins: readonly string[] }
  >
  corsOrigins: readonly string[]
  /** Local composition only: POST /auth/demo-session issues a session for this user. */
  demoUserId?: string
  /**
   * Called after a sync job is persisted. Production leaves this unset (apps/worker executes
   * the queue); the single-process demo uses it to run the job in-process.
   */
  onSyncEnqueued?: (workspaceId: string) => void
  now?: () => Date
  /** Outbound policy for user-configured REST sources; defaults to public HTTPS only. */
  restEgress?: EgressPolicy
  /** Exact provider callback URLs registered with OAuth providers. */
  oauthRedirectUris?: Readonly<Record<string, string>>
  /** Optional, server-side-only narrative layer over deterministic semantic evidence. */
  ai?: AiGateway
  /** Internal aggregate metrics + bounded traces. Never accepts tenant/user labels. */
  telemetry?: TelemetryRegistry
  /** Enables protected internal telemetry export when configured server-side. */
  telemetryToken?: string
}

const CURRENCY = /^[A-Z]{3}$/

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

function sessionDto(user: AuthUser, session: IssuedSession): AuthSessionDto {
  return {
    accessToken: session.accessToken,
    accessExpiresAt: session.accessExpiresAt,
    refreshToken: session.refreshToken,
    refreshExpiresAt: session.refreshExpiresAt,
    user: { id: user.id, email: user.email, displayName: user.displayName },
  }
}

async function optionalNarrative(
  ai: AiGateway | undefined,
  workspaceId: string,
  input: GroundedNarrativeInput,
  telemetry?: TelemetryRegistry,
): Promise<{ narrative: AiNarrativeDto | null; warning: string | null }> {
  if (!ai) return { narrative: null, warning: null }
  const startedAt = Date.now()
  try {
    const generated = await generateGroundedNarrative(ai, workspaceId, input)
    const durationMs = Math.max(0, Date.now() - startedAt)
    telemetry?.increment('aera_ai_requests_total', 1, {
      component: 'api',
      operation: 'grounded_narrative',
      result: 'success',
    })
    telemetry?.observe('aera_ai_request_duration_ms', durationMs, {
      component: 'api',
      operation: 'grounded_narrative',
      result: 'success',
    })
    return {
      narrative: {
        text: generated.text,
        providerId: generated.providerId,
        model: generated.model,
        promptVersion: generated.promptVersion,
        usage: generated.usage,
      },
      warning: null,
    }
  } catch {
    const durationMs = Math.max(0, Date.now() - startedAt)
    telemetry?.increment('aera_ai_requests_total', 1, {
      component: 'api',
      operation: 'grounded_narrative',
      result: 'error',
    })
    telemetry?.increment('aera_ai_failures_total', 1, {
      component: 'api',
      operation: 'grounded_narrative',
    })
    telemetry?.observe('aera_ai_request_duration_ms', durationMs, {
      component: 'api',
      operation: 'grounded_narrative',
      result: 'error',
    })
    // AI narrative is an optional presentation layer; deterministic evidence must still succeed.
    return { narrative: null, warning: 'AI_NARRATIVE_UNAVAILABLE' }
  }
}

function telemetryAuthorized(header: string | undefined, expected: string): boolean {
  const actual = bearer(header)
  if (!actual) return false
  const left = Buffer.from(actual)
  const right = Buffer.from(expected)
  return left.length === right.length && timingSafeEqual(left, right)
}

function apiTelemetryOperation(path: string): string {
  if (path.endsWith('/analytics/query')) return 'analytics_query'
  if (path.endsWith('/ask')) return 'ask_aera'
  if (path.includes('/internal/telemetry/')) return 'telemetry_export'
  if (path.includes('/integrations/oauth/')) return 'oauth_callback'
  if (path.includes('/integrations/') && path.endsWith('/oauth/start')) return 'oauth_start'
  if (path.includes('/sources/rest/')) return 'rest_source'
  if (path.startsWith('/v1/tracking/')) return 'tracking_intake'
  if (path.startsWith('/v1/auth/')) return 'auth'
  if (path === '/v1/health') return 'health'
  return 'api'
}

function trackingClientKey(c: Context<Env>, siteKey: string): string {
  const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
  const address =
    c.req.header('cf-connecting-ip') ??
    c.req.header('x-real-ip') ??
    forwarded ??
    c.req.header('origin') ??
    'unknown'
  return `${siteKey}:${address}`
}

export function createApp(options: ApiOptions) {
  const now = options.now ?? (() => new Date())
  const auth = options.auth
  const store: TenantStore = options.runtime.store
  const loginLimiter = new RateLimiter(now, 10, 15 * 60_000)
  // Registration performs memory-hard password hashing. Bound both repeated-email abuse and
  // random-email CPU exhaustion; the global ceiling cannot be bypassed with spoofed headers.
  const registrationEmailLimiter = new RateLimiter(now, 5, 15 * 60_000)
  const registrationGlobalLimiter = new RateLimiter(now, 30, 5 * 60_000, 1)
  const trackingLimiter = new RateLimiter(now, 600, 60_000)
  const trackingSiteLimiter = new RateLimiter(now, 6_000, 60_000)
  const startedAt = now().getTime()
  const app = new Hono<Env>().basePath('/v1')
  const narrative = (workspaceId: string, input: GroundedNarrativeInput) =>
    optionalNarrative(options.ai, workspaceId, input, options.telemetry)

  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID())
    await next()
    c.header('x-request-id', c.get('requestId'))
  })
  app.use('*', async (c, next) => {
    const telemetry = options.telemetry
    if (!telemetry) return next()
    const startedAtMs = Date.now()
    const startedAt = new Date(startedAtMs).toISOString()
    const operation = apiTelemetryOperation(c.req.path)
    let status = 500
    try {
      await next()
      status = c.res.status
    } catch (error) {
      status =
        error instanceof HttpError
          ? error.status
          : error instanceof AuthError
            ? httpErrorFromAuth(error).status
            : 500
      throw error
    } finally {
      const durationMs = Math.max(0, Date.now() - startedAtMs)
      const result = status < 400 ? 'success' : 'error'
      const labels = {
        component: 'api' as const,
        method: c.req.method,
        status_family: `${Math.floor(status / 100)}xx`,
        operation,
      }
      telemetry.increment('aera_http_requests_total', 1, labels)
      telemetry.observe('aera_http_request_duration_ms', durationMs, labels)
      if (operation === 'analytics_query')
        telemetry.observe('aera_analytics_query_duration_ms', durationMs, {
          component: 'api',
          operation,
          result,
        })
      telemetry.recordSpan({
        traceId: traceIdFromRequestId(c.get('requestId')),
        spanId: spanIdFromRequestId(c.get('requestId')),
        parentSpanId: null,
        name: 'http.request',
        component: 'api',
        startedAt,
        durationMs,
        status: status < 400 ? 'ok' : 'error',
        attributes: { method: c.req.method, status: String(status), operation },
      })
    }
  })
  app.use(
    '*',
    secureHeaders({
      // The desktop (Tauri / Vite) calls this API from another origin. CORP:same-origin
      // would make fetch() fail even when CORS allows the Origin.
      crossOriginResourcePolicy: false,
    }),
  )
  app.use(
    '*',
    bodyLimit({
      maxSize: 256 * 1024,
      onError: () => {
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'errors.payloadTooLarge')
      },
    }),
  )
  // The public tracking intake accepts any origin but never credentials.
  app.use(
    '/tracking/*',
    cors({ origin: '*', allowMethods: ['POST'], allowHeaders: ['content-type'], maxAge: 86_400 }),
  )
  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/v1/tracking/')) return next()
    return cors({
      origin: (origin) => (options.corsOrigins.includes(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowHeaders: ['authorization', 'content-type', 'x-aera-client'],
      exposeHeaders: ['x-request-id'],
      maxAge: 600,
    })(c, next)
  })

  app.onError((err, c) => {
    const requestId = c.get('requestId') ?? 'unknown'
    const http = err instanceof AuthError ? httpErrorFromAuth(err) : err
    if (http instanceof HttpError) {
      return c.json<ApiErrorDto>(
        {
          error: {
            code: http.code,
            messageKey: http.messageKey,
            requestId,
            ...(http.fields ? { fields: http.fields } : {}),
          },
        },
        http.status,
      )
    }
    console.error(`[api] ${requestId} unhandled`, err instanceof Error ? err.name : 'unknown')
    return c.json<ApiErrorDto>(
      { error: { code: 'INTERNAL', messageKey: 'errors.internal', requestId } },
      500,
    )
  })
  app.notFound((c) =>
    c.json<ApiErrorDto>(
      {
        error: { code: 'NOT_FOUND', messageKey: 'errors.notFound', requestId: c.get('requestId') },
      },
      404,
    ),
  )

  const requireUser = async (c: Context<Env>): Promise<string> => {
    const { userId } = await auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    return userId
  }

  /** Membership is resolved server-side from the session; a workspace id alone grants nothing. */
  const access = async (
    c: Context<Env>,
    minRole: WorkspaceRole = 'viewer',
  ): Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }> => {
    const userId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await store.listMemberships(userId)).find(
      (m) => m.workspaceId === workspaceId,
    )
    if (!membership || !workspaceId)
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!roleAllows(membership.role, minRole))
      throw new HttpError(403, 'FORBIDDEN', 'errors.forbidden')
    return { repo: await store.forWorkspace(workspaceId), role: membership.role }
  }

  const analysisFor = async (
    c: Context<Env>,
    repo: WorkspaceRepository,
  ): Promise<WorkspaceAnalysis> => {
    const workspace = await repo.getWorkspace()
    const at = now()
    try {
      const periods = parsePeriods(c.req.query(), at, workspace.entitlements.historyDays)
      return await analyzeWorkspace(repo, { ...periods, now: at })
    } catch (err) {
      if (err instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw err
    }
  }

  const oauthFailure = (error: unknown, providerKey: string): never => {
    if (error instanceof EntitlementError)
      throw new HttpError(409, 'ENTITLEMENT_EXCEEDED', 'errors.entitlementExceeded')
    if (error instanceof ConnectorError) {
      options.telemetry?.increment('aera_provider_errors_total', 1, {
        component: 'api',
        provider: providerKey,
        result: error.code,
      })
      if (error.code === 'RATE_LIMITED') {
        options.telemetry?.increment('aera_provider_rate_limits_total', 1, {
          component: 'api',
          provider: providerKey,
        })
        throw new HttpError(429, error.code, 'errors.rateLimited')
      }
      if (error.code === 'PROVIDER_UNAVAILABLE')
        throw new HttpError(502, error.code, 'errors.internal')
      if (error.code === 'AUTH_SCOPE_MISSING')
        throw new HttpError(403, error.code, 'errors.forbidden')
      if (['AUTH_INVALID', 'AUTH_EXPIRED', 'AUTH_REVOKED'].includes(error.code))
        throw new HttpError(400, error.code, 'errors.validation')
    }
    throw error
  }

  app.get('/health', (c) =>
    c.json<HealthDto>({
      status: 'ok',
      version: API_BUILD_VERSION,
      commitSha: options.buildSha ?? null,
      uptimeSeconds: Math.round((now().getTime() - startedAt) / 1000),
    }),
  )

  app.get('/internal/telemetry/metrics', (c) => {
    if (!options.telemetry || !options.telemetryToken)
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (!telemetryAuthorized(c.req.header('authorization'), options.telemetryToken))
      throw new HttpError(401, 'UNAUTHENTICATED', 'errors.unauthenticated')
    c.header('cache-control', 'no-store')
    return c.text(options.telemetry.renderPrometheus(), 200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
    })
  })

  app.get('/internal/telemetry/traces', (c) => {
    if (!options.telemetry || !options.telemetryToken)
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    if (!telemetryAuthorized(c.req.header('authorization'), options.telemetryToken))
      throw new HttpError(401, 'UNAUTHENTICATED', 'errors.unauthenticated')
    c.header('cache-control', 'no-store')
    return c.json({ spans: options.telemetry.snapshot().recentSpans })
  })

  // Public synthetic fixture for the Universal REST wizard. It exposes no tenant data, secrets,
  // credentials or identifiers from production storage and is safe to use as an end-to-end smoke source.
  app.get('/self-test/orders', (c) =>
    c.json({
      source: 'aera-self-test',
      synthetic: true,
      items: selfTestOrders(now()),
    }),
  )

  app.get('/self-test/operational-signals', (c) =>
    c.json({
      source: 'aera-self-test',
      synthetic: true,
      items: selfTestOperationalSignals(now()),
    }),
  )

  app.get('/auth/config', (c) =>
    c.json<AuthConfigDto>({
      registrationOpen: auth.registrationOpen,
      demoAvailable: options.demoUserId !== undefined,
    }),
  )

  app.post('/auth/register', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    if (
      !registrationGlobalLimiter.allow('all') ||
      !registrationEmailLimiter.allow(normalizeEmail(email))
    )
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const { user, session } = await auth.register(
      {
        email,
        password: stringField(body, 'password', { max: 256 })!,
        displayName: stringField(body, 'displayName', { max: 120 })!,
      },
      clientLabel(c),
    )
    return c.json<AuthSessionDto>(sessionDto(user, session), 201)
  })

  app.post('/auth/login', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const password = stringField(body, 'password', { max: 256 })!
    if (!loginLimiter.allow(`email:${email.trim().toLowerCase()}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const { user, session } = await auth.login({ email, password }, clientLabel(c))
    return c.json<AuthSessionDto>(sessionDto(user, session))
  })

  app.post('/auth/refresh', async (c) => {
    const body = await jsonObject(c)
    const session = await auth.refresh(stringField(body, 'refreshToken', { max: 512 }))
    const user = await auth.store.getUser(session.userId)
    if (!user) throw new AuthError('UNAUTHENTICATED')
    return c.json<AuthSessionDto>(sessionDto(user, session))
  })

  app.post('/auth/demo-session', async (c) => {
    if (!options.demoUserId) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const user = await auth.store.getUser(options.demoUserId)
    if (!user) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    return c.json<AuthSessionDto>(
      sessionDto(user, await auth.issueSession(user.id, clientLabel(c))),
    )
  })

  app.post('/auth/logout', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { refreshToken?: unknown }
    const accessToken = bearer(c.req.header('authorization'))
    await auth.logout({
      ...(accessToken ? { accessToken } : {}),
      ...(typeof body.refreshToken === 'string' ? { refreshToken: body.refreshToken } : {}),
    })
    return c.body(null, 204)
  })

  app.get('/me', async (c) => {
    const userId = await requireUser(c)
    const memberships = await store.listMemberships(userId)
    const workspaces = await Promise.all(
      memberships.map(async (m) =>
        workspaceSummary(await (await store.forWorkspace(m.workspaceId)).getWorkspace(), m.role),
      ),
    )
    const user = await auth.store.getUser(userId)
    return c.json<MeDto>({
      user: { id: userId, email: user?.email ?? null, displayName: user?.displayName ?? userId },
      workspaces,
    })
  })

  app.get('/integrations/catalog', async (c) => {
    await requireUser(c)
    return c.json<IntegrationCatalogDto>({
      providers: integrationCatalog().map((entry) => ({
        ...entry,
        connectable:
          entry.connectable &&
          (!entry.authMethods.includes('oauth2') ||
            options.oauthRedirectUris?.[entry.providerKey] !== undefined),
      })),
    })
  })

  app.get('/metrics/catalog', async (c) => {
    await requireUser(c)
    return c.json<MetricCatalogDto>({
      metrics: metricDefinitions().map((definition) => ({ ...definition })),
    })
  })

  app.post('/workspaces/:workspaceId/analytics/query', async (c) => {
    const { repo } = await access(c)
    const body = await jsonObject(c)
    const metricKey = stringField(body, 'metricKey', { max: 96 })!
    const rawDimensions = body['dimensions']
    if (
      rawDimensions !== undefined &&
      (!Array.isArray(rawDimensions) ||
        rawDimensions.some((item) => item !== 'acquisition_channel'))
    )
      throw new HttpError(422, 'ANALYTICS_DIMENSION_INVALID', 'errors.validation', {
        dimensions: 'INVALID',
      })
    const dimensions = (rawDimensions ?? []) as Array<'acquisition_channel'>
    const rawTimeGrain = body['timeGrain']
    if (rawTimeGrain !== undefined && rawTimeGrain !== 'period' && rawTimeGrain !== 'day')
      throw new HttpError(422, 'ANALYTICS_TIME_GRAIN_INVALID', 'errors.validation', {
        timeGrain: 'INVALID',
      })
    const timeGrain = (rawTimeGrain ?? 'period') as 'period' | 'day'
    const workspace = await repo.getWorkspace()
    const at = now()
    let periods
    try {
      periods = parsePeriods(
        {
          ...(typeof body['days'] === 'number' ? { days: String(body['days']) } : {}),
          ...(typeof body['from'] === 'string' ? { from: body['from'] } : {}),
          ...(typeof body['to'] === 'string' ? { to: body['to'] } : {}),
        },
        at,
        workspace.entitlements.historyDays,
      )
    } catch (error) {
      if (error instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw error
    }
    const analysis = await analyzeWorkspace(repo, { ...periods, now: at })
    try {
      const result = queryAnalytics(analysis, { metricKey, dimensions, timeGrain })
      const [metric] = metricsDto(analysis, [result.definition.key])
      if (!metric) throw new Error(`Metric result missing: ${result.definition.key}`)
      return c.json<AnalyticsQueryResultDto>({
        definition: { ...result.definition },
        period: analysis.current.period,
        comparison: analysis.comparison.period,
        metric,
        data: result.rows,
        series: result.series,
        warnings: result.warnings,
      })
    } catch (error) {
      if (error instanceof AnalyticsQueryError)
        throw new HttpError(422, error.code, 'errors.validation')
      throw error
    }
  })

  app.post('/workspaces/:workspaceId/ask', async (c) => {
    const { repo } = await access(c)
    const body = await jsonObject(c)
    const question = stringField(body, 'question', { max: 500 })!
    const plan = planAskAera(question)
    const planDto = {
      intent: plan.intent,
      metricKey: plan.metricKey,
      dimensions: plan.dimensions,
      periodPreset: plan.periodPreset,
      timeGrain: plan.timeGrain,
      compare: plan.compare,
    }

    if (plan.status === 'unsupported')
      return c.json<AskAeraResponseDto>({
        status: 'unsupported',
        answerKey:
          plan.reason === 'DIMENSION_NOT_SUPPORTED'
            ? 'ask.answer.dimensionUnsupported'
            : plan.reason === 'TIME_GRAIN_NOT_SUPPORTED'
              ? 'ask.answer.timeGrainUnsupported'
              : 'ask.answer.unsupported',
        params: {},
        plan: planDto,
        evidence: null,
        investigation: null,
        dataQuality: null,
        connections: null,
        narrative: null,
        citations: [],
        warnings: [plan.reason],
      })

    const workspace = await repo.getWorkspace()
    const at = now()
    const rawDays = typeof body['days'] === 'number' ? body['days'] : 30
    if (![7, 14, 30, 90].includes(rawDays))
      throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')

    let periods
    try {
      periods = parsePeriods(
        naturalPeriodQuery(plan.periodPreset, at, workspace.timezone, rawDays as 7 | 14 | 30 | 90),
        at,
        workspace.entitlements.historyDays,
      )
    } catch (error) {
      if (error instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw error
    }

    const narrativeBase = {
      locale: workspace.locale,
      intent: plan.intent,
      period: periods.period,
      comparisonPeriod: periods.comparison,
    }

    if (plan.intent === 'integration_health') {
      const [connections, records, jobs] = await Promise.all([
        repo.listConnections(),
        repo.listRecords(),
        repo.listSyncJobs(),
      ])
      const latest = latestJobs(jobs)
      const active = connections.filter((connection) => connection.health.status !== 'disconnected')
      const dto: ConnectionsDto = {
        businessSlots: {
          used: active.filter((connection) => connection.kind === 'business').length,
          max: workspace.entitlements.maxBusinessConnections,
        },
        connections: active.map((connection) =>
          connectionDto(connection, records, at, latest.get(connection.id)),
        ),
      }
      const attention = dto.connections.filter(
        (connection) =>
          connection.stale ||
          connection.status !== 'healthy' ||
          !['succeeded', 'partial'].includes(connection.syncState),
      ).length
      const warnings = attention > 0 ? ['INTEGRATIONS_REQUIRE_ATTENTION'] : []
      const generated = await narrative(repo.workspaceId, {
        ...narrativeBase,
        metric: null,
        facts: { connections: dto.connections.length, attention },
        rows: [],
        series: [],
        warnings,
        investigation: null,
      })
      return c.json<AskAeraResponseDto>({
        status: 'answered',
        answerKey: 'ask.answer.integrationHealth',
        params: { connections: dto.connections.length, attention },
        plan: planDto,
        evidence: null,
        investigation: null,
        dataQuality: null,
        connections: dto,
        narrative: generated.narrative,
        citations: [],
        warnings: generated.warning ? [...warnings, generated.warning] : warnings,
      })
    }

    const analysis = await analyzeWorkspace(repo, { ...periods, now: at })

    if (plan.intent === 'data_quality') {
      const quality = dataQualityDto(analysis)
      const openIssues = quality.issues.length
      const warnings = openIssues > 0 ? ['DATA_QUALITY_ISSUES_PRESENT'] : []
      const generated = await narrative(repo.workspaceId, {
        ...narrativeBase,
        metric: null,
        facts: { issues: openIssues, critical: quality.bySeverity.critical },
        rows: [],
        series: [],
        warnings,
        investigation: null,
      })
      return c.json<AskAeraResponseDto>({
        status: 'answered',
        answerKey: 'ask.answer.dataQuality',
        params: { issues: openIssues, critical: quality.bySeverity.critical },
        plan: planDto,
        evidence: null,
        investigation: null,
        dataQuality: quality,
        connections: null,
        narrative: generated.narrative,
        citations: [],
        warnings: generated.warning ? [...warnings, generated.warning] : warnings,
      })
    }

    if (plan.intent === 'investigation_reason') {
      const investigations = (await repo.listInvestigations())
        .filter(
          (investigation) =>
            investigation.status === 'open' &&
            (plan.metricKey === null || investigation.primaryMetricKey === plan.metricKey),
        )
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      const investigation = investigations[0] ?? null
      const warnings = investigation ? [] : ['INVESTIGATION_NOT_AVAILABLE']
      const generated = investigation
        ? await narrative(repo.workspaceId, {
            ...narrativeBase,
            period: investigation.period,
            comparisonPeriod: investigation.comparisonPeriod,
            metric: null,
            facts: {
              hypotheses: investigation.hypotheses.length,
              evidence: investigation.evidence.length,
            },
            rows: [],
            series: [],
            warnings,
            investigation: {
              primaryMetricKey: investigation.primaryMetricKey,
              confidence: investigation.confidence,
              hypotheses: investigation.hypotheses.map((hypothesis, index) => ({
                rank: hypothesis.rank ?? index + 1,
                candidateMetricKey: hypothesis.candidateMetricKey ?? null,
                relationship: hypothesis.relationship ?? null,
                evidenceStrength: hypothesis.evidenceStrength ?? 'weak',
                relativeMovement: hypothesis.relativeMovement ?? null,
              })),
            },
          })
        : { narrative: null, warning: null }
      return c.json<AskAeraResponseDto>({
        status: investigation ? 'answered' : 'unavailable',
        answerKey: investigation
          ? 'ask.answer.investigation'
          : 'ask.answer.investigationUnavailable',
        params: {
          ...(plan.metricKey ? { metricKey: plan.metricKey } : {}),
          hypotheses: investigation?.hypotheses.length ?? 0,
        },
        plan: planDto,
        evidence: null,
        investigation,
        dataQuality: null,
        connections: null,
        narrative: generated.narrative,
        citations: [],
        warnings: generated.warning ? [...warnings, generated.warning] : warnings,
      })
    }

    const result = queryAnalytics(analysis, {
      metricKey: plan.metricKey,
      dimensions: plan.dimensions,
      timeGrain: plan.timeGrain,
    })
    const [metric] = metricsDto(analysis, [result.definition.key])
    if (!metric) throw new Error(`Metric result missing: ${result.definition.key}`)
    const evidence: AnalyticsQueryResultDto = {
      definition: { ...result.definition },
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      metric,
      data: result.rows,
      series: result.series,
      warnings: result.warnings,
    }
    const unavailable = metric.availability === 'unavailable' || metric.value === null
    const answerKey: AskAeraResponseDto['answerKey'] = unavailable
      ? 'ask.answer.unavailable'
      : plan.intent === 'metric_trend'
        ? 'ask.answer.metricTrend'
        : plan.intent === 'metric_comparison'
          ? 'ask.answer.metricComparison'
          : plan.dimensions.length > 0
            ? 'ask.answer.metricByChannel'
            : 'ask.answer.metric'
    const generated = unavailable
      ? { narrative: null, warning: null }
      : await narrative(repo.workspaceId, {
          ...narrativeBase,
          metric: {
            key: metric.key,
            unit: metric.unit,
            value: metric.value,
            comparisonValue: metric.comparisonValue,
            change: metric.change,
            trust: metric.trust,
            availability: metric.availability,
            currency: metric.currency ?? null,
          },
          facts: {
            rows: result.rows.length,
            seriesPoints: result.series.length,
          },
          rows: result.rows.map((row) => ({ dimensions: row.dimensions, value: row.value })),
          series: result.series,
          warnings: result.warnings,
          investigation: null,
        })
    return c.json<AskAeraResponseDto>({
      status: unavailable ? 'unavailable' : 'answered',
      answerKey,
      params: {
        metricKey: metric.key,
        ...(metric.change !== null ? { changePercent: Math.round(metric.change * 100) } : {}),
        ...(plan.intent === 'metric_trend' ? { points: result.series.length } : {}),
      },
      plan: planDto,
      evidence,
      investigation: null,
      dataQuality: null,
      connections: null,
      narrative: generated.narrative,
      citations: [
        {
          metricKey: metric.key,
          trust: metric.trust,
          availability: metric.availability,
          calculatedAt: metric.calculatedAt,
          dataFreshnessSeconds: metric.dataFreshnessSeconds,
          provenance: metric.provenance,
        },
      ],
      warnings: generated.warning ? [...result.warnings, generated.warning] : result.warnings,
    })
  })

  app.get('/workspaces/:workspaceId/business-graph', async (c) => {
    const { repo } = await access(c)
    const relation = c.req.query('relation')
    if (
      relation !== undefined &&
      !BUSINESS_GRAPH_RELATIONS.includes(relation as (typeof BUSINESS_GRAPH_RELATIONS)[number])
    )
      throw new HttpError(422, 'BUSINESS_GRAPH_RELATION_INVALID', 'errors.validation')
    const rawLimit = c.req.query('limit')
    const limit = rawLimit === undefined ? 200 : Number(rawLimit)
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new HttpError(422, 'BUSINESS_GRAPH_LIMIT_INVALID', 'errors.validation')

    const [storedEdges, records] = await Promise.all([
      repo.listBusinessGraphEdges(),
      repo.listRecords(),
    ])
    const byId = new Map(records.map((record) => [record.id, record]))
    const filtered = storedEdges
      .filter((edge) => relation === undefined || edge.relationType === relation)
      .sort(
        (a, b) =>
          b.validFrom.localeCompare(a.validFrom) ||
          a.fromRecordId.localeCompare(b.fromRecordId) ||
          a.toRecordId.localeCompare(b.toRecordId),
      )
    const selected = filtered.slice(0, limit)
    const edges = selected.flatMap((edge) => {
      const from = byId.get(edge.fromRecordId)
      const to = byId.get(edge.toRecordId)
      if (!from || !to) return []
      return [
        {
          from: { id: from.id, canonicalType: from.canonicalType, connectionId: from.connectionId },
          to: { id: to.id, canonicalType: to.canonicalType, connectionId: to.connectionId },
          relationType: edge.relationType,
          sourceConnectionId: edge.sourceConnectionId,
          attributionMethod: edge.attributionMethod,
          confidence: edge.confidence,
          validFrom: edge.validFrom,
          validTo: edge.validTo,
        },
      ]
    })
    return c.json<BusinessGraphDto>({
      edges,
      generatedAt:
        filtered.length === 0
          ? null
          : filtered.reduce(
              (latest, edge) => (edge.calculatedAt > latest ? edge.calculatedAt : latest),
              filtered[0]!.calculatedAt,
            ),
      totalEdges: filtered.length,
      hasMore: filtered.length > selected.length,
    })
  })

  app.get('/workspaces/:workspaceId/investigations', async (c) => {
    const { repo } = await access(c)
    return c.json<InvestigationsDto>({ investigations: await repo.listInvestigations() })
  })

  app.get('/workspaces/:workspaceId/investigations/:investigationId', async (c) => {
    const { repo } = await access(c)
    const investigation = await repo.getInvestigation(c.req.param('investigationId'))
    if (!investigation) throw new HttpError(404, 'INVESTIGATION_NOT_FOUND', 'errors.notFound')
    return c.json<InvestigationDto>(investigation)
  })

  app.post('/workspaces/:workspaceId/investigations', async (c) => {
    const { repo } = await access(c)
    const body = await jsonObject(c)
    const rawPeriod = body['period']
    if (!rawPeriod || typeof rawPeriod !== 'object' || Array.isArray(rawPeriod))
      throw new HttpError(422, 'INVESTIGATION_PERIOD_INVALID', 'errors.validation', {
        period: 'INVALID',
      })
    const periodObject = rawPeriod as Record<string, unknown>
    if (typeof periodObject['from'] !== 'string' || typeof periodObject['to'] !== 'string')
      throw new HttpError(422, 'INVESTIGATION_PERIOD_INVALID', 'errors.validation', {
        period: 'INVALID',
      })
    const request: CreateInvestigationDto = {
      insightId: stringField(body, 'insightId', { max: 256 })!,
      period: { from: periodObject['from'], to: periodObject['to'] },
    }
    const workspace = await repo.getWorkspace()
    let periods
    try {
      periods = parsePeriods(
        { from: request.period.from, to: request.period.to },
        now(),
        workspace.entitlements.historyDays,
      )
    } catch (error) {
      if (error instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw error
    }
    const analysis = await analyzeWorkspace(repo, { ...periods, now: now() })
    const insight = analysis.insights.find((item) => item.id === request.insightId)
    if (!insight) throw new HttpError(404, 'INSIGHT_NOT_FOUND', 'errors.notFound')
    const [records, graphEdges] = await Promise.all([
      repo.listRecords(),
      repo.listBusinessGraphEdges(),
    ])
    const actorId = c.get('userId')
    const investigation = buildInvestigation({
      id: `inv_${randomUUID()}`,
      workspaceId: repo.workspaceId,
      insight,
      current: analysis.current,
      comparison: analysis.comparison,
      records,
      graphEdges,
      createdBy: actorId,
      now: now(),
    })
    await repo.saveInvestigation(investigation)
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'investigation_created',
      targetType: 'investigation',
      targetId: investigation.id,
      at: investigation.createdAt,
      details: {
        triggerType: insight.type,
        primaryMetricKey: investigation.primaryMetricKey ?? '',
        confidence: investigation.confidence,
      },
    })
    return c.json<InvestigationDto>(investigation, 201)
  })

  app.get('/workspaces/:workspaceId/alert-rules', async (c) => {
    const { repo } = await access(c)
    return c.json<AlertRulesDto>({ rules: await repo.listAlertRules() })
  })

  app.post('/workspaces/:workspaceId/alert-rules', async (c) => {
    const { repo } = await access(c, 'admin')
    const body = await jsonObject(c)
    const name = stringField(body, 'name', { max: 120 })!.trim()
    if (!name)
      throw new HttpError(422, 'ALERT_RULE_NAME_INVALID', 'errors.validation', {
        name: 'REQUIRED',
      })
    const request: CreateAlertRuleDto = {
      name,
      kinds: alertKindsField(body)!,
      minimumSeverity: alertSeverityField(body)!,
      destinations: alertDestinationsField(body)!,
    }
    const at = now().toISOString()
    const rule = {
      id: `rule_${randomUUID()}`,
      workspaceId: repo.workspaceId,
      enabled: true,
      ...request,
      createdAt: at,
      updatedAt: at,
    }
    await repo.saveAlertRule(rule)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'alert_rule_created',
      targetType: 'alert_rule',
      targetId: rule.id,
      at,
      details: {
        name: rule.name,
        minimumSeverity: rule.minimumSeverity,
        destinations: rule.destinations.length,
      },
    })
    return c.json<AlertRulesDto>({ rules: await repo.listAlertRules() }, 201)
  })

  app.patch('/workspaces/:workspaceId/alert-rules/:ruleId', async (c) => {
    const { repo } = await access(c, 'admin')
    const existing = await repo.getAlertRule(c.req.param('ruleId'))
    if (!existing) throw new HttpError(404, 'ALERT_RULE_NOT_FOUND', 'errors.notFound')
    const body = await jsonObject(c)
    const name = stringField(body, 'name', { max: 120, optional: true })?.trim()
    if (name !== undefined && !name)
      throw new HttpError(422, 'ALERT_RULE_NAME_INVALID', 'errors.validation', {
        name: 'INVALID',
      })
    const enabled = body['enabled']
    if (enabled !== undefined && typeof enabled !== 'boolean')
      throw new HttpError(422, 'ALERT_RULE_ENABLED_INVALID', 'errors.validation', {
        enabled: 'INVALID',
      })
    const patch: UpdateAlertRuleDto = {
      ...(name !== undefined ? { name } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(body['kinds'] !== undefined ? { kinds: alertKindsField(body, true)! } : {}),
      ...(body['minimumSeverity'] !== undefined
        ? { minimumSeverity: alertSeverityField(body, true)! }
        : {}),
      ...(body['destinations'] !== undefined
        ? { destinations: alertDestinationsField(body, true)! }
        : {}),
    }
    const updated = { ...existing, ...patch, updatedAt: now().toISOString() }
    await repo.saveAlertRule(updated)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'alert_rule_updated',
      targetType: 'alert_rule',
      targetId: updated.id,
      at: updated.updatedAt,
      details: { enabled: updated.enabled, minimumSeverity: updated.minimumSeverity },
    })
    return c.json<AlertRulesDto>({ rules: await repo.listAlertRules() })
  })

  app.get('/workspaces/:workspaceId/alerts', async (c) => {
    const { repo } = await access(c)
    return c.json<AlertsDto>({
      alerts: await repo.listAlerts(),
      rules: await repo.listAlertRules(),
    })
  })

  app.post('/workspaces/:workspaceId/alerts/evaluate', async (c) => {
    const { repo } = await access(c)
    const at = now()
    let rules = await repo.listAlertRules()
    if (rules.length === 0) {
      const defaultRule = defaultInAppAlertRule(repo.workspaceId, at.toISOString())
      await repo.saveAlertRule(defaultRule)
      rules = [defaultRule]
    }
    const analysis = await analysisFor(c, repo)
    const candidates = alertsForInsights(
      repo.workspaceId,
      rules,
      analysis.insights,
      at.toISOString(),
    )
    await Promise.all(candidates.map((alert) => repo.saveAlert(alert)))
    return c.json<AlertsDto>({ alerts: await repo.listAlerts(), rules })
  })

  app.post('/workspaces/:workspaceId/alerts/:alertId/acknowledge', async (c) => {
    const { repo } = await access(c)
    const at = now().toISOString()
    const actorId = c.get('userId')
    const alert = await repo.acknowledgeAlert(c.req.param('alertId'), actorId, at)
    if (!alert) throw new HttpError(404, 'ALERT_NOT_FOUND', 'errors.notFound')
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'alert_acknowledged',
      targetType: 'alert',
      targetId: alert.id,
      at,
      details: { kind: alert.kind, severity: alert.severity },
    })
    return c.json<AlertDto>(alert)
  })

  app.post('/workspaces/:workspaceId/alerts/:alertId/resolve', async (c) => {
    const { repo } = await access(c, 'admin')
    const at = now().toISOString()
    const actorId = c.get('userId')
    const alert = await repo.resolveAlert(c.req.param('alertId'), actorId, at)
    if (!alert) throw new HttpError(404, 'ALERT_NOT_FOUND', 'errors.notFound')
    await repo.appendAudit({
      id: randomUUID(),
      actorId,
      action: 'alert_resolved',
      targetType: 'alert',
      targetId: alert.id,
      at,
      details: { kind: alert.kind, severity: alert.severity },
    })
    return c.json<AlertDto>(alert)
  })

  app.post('/workspaces/:workspaceId/integrations/:provider/oauth/start', async (c) => {
    const { repo } = await access(c, 'admin')
    const providerKey = c.req.param('provider')
    const redirectUri = options.oauthRedirectUris?.[providerKey]
    if (!redirectUri) throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.validation')
    try {
      const started = await options.runtime.beginOAuth(repo, {
        providerKey,
        actorId: c.get('userId'),
        redirectUri,
      })
      return c.json<OAuthStartDto>(started, 201)
    } catch (error) {
      return oauthFailure(error, providerKey)
    }
  })

  app.get('/integrations/oauth/:provider/callback', async (c) => {
    const providerKey = c.req.param('provider')
    const redirectUri = options.oauthRedirectUris?.[providerKey]
    if (!redirectUri) throw new HttpError(409, 'OAUTH_NOT_CONFIGURED', 'errors.validation')
    const state = c.req.query('state')
    const code = c.req.query('code')
    if (!state || !code) throw new HttpError(400, 'OAUTH_CALLBACK_INVALID', 'errors.validation')
    try {
      const completed = await options.runtime.completeOAuth({
        providerKey,
        state,
        code,
        redirectUri,
      })
      options.onSyncEnqueued?.(completed.connection.workspaceId)
      if ((c.req.header('accept') ?? '').includes('text/html')) {
        return c.html(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
  <title>AERA connection complete</title>
</head>
<body style="font:16px system-ui;background:#f7f9fc;color:#152033;display:grid;place-items:center;min-height:100vh;margin:0">
  <main style="max-width:520px;padding:32px;text-align:center">
    <h1 style="font-size:24px;margin:0 0 10px">Connection complete</h1>
    <p style="color:#667085;line-height:1.55">Return to AERA. The desktop app will detect the new integration automatically.</p>
  </main>
</body>
</html>`)
      }
      return c.json<OAuthCallbackDto>({
        connection: connectionDto(completed.connection, [], now(), completed.job),
        jobId: completed.job.id,
        jobState: completed.job.state,
      })
    } catch (error) {
      return oauthFailure(error, providerKey)
    }
  })

  app.delete('/me', async (c) => {
    const userId = await requireUser(c)
    await auth.disableUser(userId)
    return c.body(null, 204)
  })

  app.post('/workspaces', async (c) => {
    const userId = await requireUser(c)
    const body = await jsonObject(c)
    const name = stringField(body, 'name', { max: 120 })!.trim()
    const baseCurrency = stringField(body, 'baseCurrency', { max: 16 })!.toUpperCase()
    const timezone = stringField(body, 'timezone', { max: 64 })!
    const expected = body['expectedBusinessSources']
    const fields: Record<string, string> = {}
    if (name.length === 0) fields['name'] = 'REQUIRED'
    if (!CURRENCY.test(baseCurrency)) fields['baseCurrency'] = 'INVALID'
    if (!isTimeZone(timezone)) fields['timezone'] = 'INVALID'
    if (!isValidExpectedBusinessSources(expected, MVP_ENTITLEMENTS))
      fields['expectedBusinessSources'] = 'OUT_OF_RANGE'
    if (Object.keys(fields).length > 0)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)
    const workspace: Workspace = {
      id: `ws_${randomUUID()}`,
      name,
      baseCurrency,
      timezone,
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
      expectedBusinessSources: expected as number,
    }
    await store.createOwnedWorkspace(workspace, userId)
    const repo = await store.forWorkspace(workspace.id)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: userId,
      action: 'workspace_changed',
      targetType: 'workspace',
      targetId: workspace.id,
      at: now().toISOString(),
      details: {
        created: true,
        expectedBusinessSources: workspace.expectedBusinessSources ?? null,
      },
    })
    return c.json<WorkspaceSummaryDto>(workspaceSummary(workspace, 'owner'), 201)
  })

  app.patch('/workspaces/:workspaceId', async (c) => {
    const { repo, role } = await access(c, 'owner')
    const body = await jsonObject(c)
    const current = await repo.getWorkspace()
    const name = stringField(body, 'name', { max: 120, optional: true })?.trim()
    const expected = body['expectedBusinessSources']
    if (name !== undefined && name.length === 0)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { name: 'REQUIRED' })
    if (expected !== undefined && !isValidExpectedBusinessSources(expected, current.entitlements))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        expectedBusinessSources: 'OUT_OF_RANGE',
      })
    const updated = await repo.updateWorkspace({
      ...(name !== undefined ? { name } : {}),
      ...(expected !== undefined ? { expectedBusinessSources: expected as number } : {}),
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'workspace_changed',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: now().toISOString(),
      details: {
        ...(name !== undefined ? { name } : {}),
        ...(expected !== undefined ? { expectedBusinessSources: expected as number } : {}),
      },
    })
    return c.json<WorkspaceSummaryDto>(workspaceSummary(updated, role))
  })

  app.get('/workspaces/:workspaceId/privacy/retention', async (c) => {
    const { repo } = await access(c, 'owner')
    const policy =
      (await repo.getRetentionPolicy()) ??
      defaultRetentionPolicy(repo.workspaceId, 'system', new Date(0).toISOString())
    return c.json<RetentionPolicyDto>(policy)
  })

  app.patch('/workspaces/:workspaceId/privacy/retention', async (c) => {
    const { repo } = await access(c, 'owner')
    const body = await jsonObject(c)
    const request: UpdateRetentionPolicyDto = {
      rawEnvelopeDays: body['rawEnvelopeDays'] as UpdateRetentionPolicyDto['rawEnvelopeDays'],
      canonicalRecordDays: body[
        'canonicalRecordDays'
      ] as UpdateRetentionPolicyDto['canonicalRecordDays'],
      operationalSignalDays: body[
        'operationalSignalDays'
      ] as UpdateRetentionPolicyDto['operationalSignalDays'],
    }
    if (
      !isRetentionDays(request.rawEnvelopeDays) ||
      !isRetentionDays(request.canonicalRecordDays) ||
      !isRetentionDays(request.operationalSignalDays)
    )
      throw new HttpError(422, 'RETENTION_POLICY_INVALID', 'errors.validation', {
        retention: 'INVALID',
      })

    const at = now().toISOString()
    const policy: RetentionPolicyDto = {
      workspaceId: repo.workspaceId,
      ...request,
      updatedBy: c.get('userId'),
      updatedAt: at,
    }
    await repo.saveRetentionPolicy(policy)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'retention_policy_changed',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at,
      details: {
        rawEnvelopeDays: policy.rawEnvelopeDays,
        canonicalRecordDays: policy.canonicalRecordDays,
        operationalSignalDays: policy.operationalSignalDays,
      },
    })
    return c.json<RetentionPolicyDto>(policy)
  })

  app.get('/workspaces/:workspaceId/privacy/export', async (c) => {
    const { repo } = await access(c, 'owner')
    const [workspace, connections, records, audit] = await Promise.all([
      repo.getWorkspace(),
      repo.listConnections(),
      repo.listRecords(),
      repo.listAudit(),
    ])
    const generatedAt = now().toISOString()
    const result: WorkspacePrivacyExportDto = {
      schemaVersion: 1,
      generatedAt,
      workspace: {
        id: workspace.id,
        name: workspace.name,
        baseCurrency: workspace.baseCurrency,
        timezone: workspace.timezone,
        locale: workspace.locale,
      },
      connections: connections.map((connection) => ({
        id: connection.id,
        kind: connection.kind,
        displayName: connection.displayName,
        providerKey: connection.providerKey,
        category: connection.category,
        status: connection.health.status,
        createdAt: connection.createdAt,
      })),
      records: records.map((record) => ({
        id: record.id,
        canonicalType: record.canonicalType,
        state: record.state ?? null,
        occurredAt: record.occurredAt,
        updatedAt: record.updatedAt,
        identifiers: record.identifiers.map((identifier) => ({
          method: identifier.method,
          value: identifier.value,
        })),
        attributes: record.attributes,
      })),
      audit: audit.map(({ workspaceId: _workspaceId, ...entry }) => entry),
    }
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'privacy_exported',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: generatedAt,
      details: { records: result.records.length, connections: result.connections.length },
    })
    return c.json<WorkspacePrivacyExportDto>(result)
  })

  app.post('/workspaces/:workspaceId/privacy/delete-provider-data', async (c) => {
    const { repo } = await access(c, 'owner')
    const body = await jsonObject(c)
    if (body['confirmation'] !== 'DELETE_PROVIDER_DATA')
      throw new HttpError(422, 'PRIVACY_DELETE_CONFIRMATION_REQUIRED', 'errors.validation', {
        confirmation: 'REQUIRED',
      })
    const at = now().toISOString()
    const result = await repo.deleteProviderDerivedData(at)
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'privacy_data_deleted',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at,
      details: {
        connectionsDeleted: result.connectionsDeleted,
        rawEnvelopesDeleted: result.rawEnvelopesDeleted,
        canonicalRecordsDeleted: result.canonicalRecordsDeleted,
      },
    })
    return c.json<PrivacyDeleteResultDto>(result)
  })

  app.get('/workspaces/:workspaceId/dashboard-layouts/overview', async (c) => {
    const { repo } = await access(c)
    const userId = c.get('userId')
    const saved = await repo.getDashboardLayout(userId, 'overview')
    if (saved) return c.json<DashboardLayoutResponseDto>({ layout: saved })

    const generated = generateOverviewDashboardLayout(await repo.listConnections())
    return c.json<DashboardLayoutResponseDto>({
      layout: generated ? { ...generated, updatedAt: null } : null,
    })
  })

  app.put('/workspaces/:workspaceId/dashboard-layouts/overview', async (c) => {
    const { repo } = await access(c)
    const body: unknown = await c.req.json().catch(() => undefined)
    const parsed = parseOverviewDashboardLayout(body)
    const layout = await repo.saveDashboardLayout(c.get('userId'), {
      ...parsed,
      updatedAt: null,
    })
    return c.json<DashboardLayoutResponseDto>({ layout })
  })

  app.get('/workspaces/:workspaceId/dashboard', async (c) => {
    const { repo, role } = await access(c)
    const analysis = await analysisFor(c, repo)
    const [records, jobs] = await Promise.all([repo.listRecords(), repo.listSyncJobs()])
    const latest = latestJobs(jobs)
    const at = now()
    return c.json<DashboardDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      workspace: workspaceSummary(analysis.workspace, role),
      kpis: metricsDto(analysis, selectHomeKpis(analysis.connections)),
      summary: analysis.connections.some(
        (conn) => conn.kind === 'business' && conn.health.status !== 'disconnected',
      )
        ? metricsDto(analysis, SUMMARY_METRICS).filter(
            (m) =>
              m.availability !== 'unavailable' ||
              ALWAYS_SHOWN.has(m.key) ||
              m.unavailableReason === 'AWAITING_FIRST_SYNC',
          )
        : [],
      funnel: analysis.current.funnel,
      topSources: analysis.current.sources.slice(0, 5).map(sourceRowDto),
      insights: insightDtos(analysis).slice(0, 3),
      connections: analysis.connections
        .filter((conn) => conn.health.status !== 'disconnected')
        .map((conn) => connectionDto(conn, records, at, latest.get(conn.id))),
      dataQuality: {
        bySeverity: analysis.dataQuality.bySeverity,
        openIssues: analysis.dataQuality.issues.length,
      },
      generatedAt: at.toISOString(),
    })
  })

  app.get('/workspaces/:workspaceId/funnel', async (c) => {
    const { repo } = await access(c)
    const analysis = await analysisFor(c, repo)
    return c.json<FunnelDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      stages: analysis.current.funnel,
      metrics: metricsDto(analysis, FUNNEL_METRICS),
    })
  })

  app.get('/workspaces/:workspaceId/sources', async (c) => {
    const { repo } = await access(c)
    const analysis = await analysisFor(c, repo)
    const [coverage] = metricsDto(analysis, ['revenue_attribution_coverage'])
    return c.json<SourcesDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      rows: analysis.current.sources.map(sourceRowDto),
      coverage: coverage!,
    })
  })

  app.get('/workspaces/:workspaceId/revenue', async (c) => {
    const { repo } = await access(c)
    const analysis = await analysisFor(c, repo)
    const conflictCounts = new Map<string, number>()
    for (const conflict of analysis.current.resolution.conflicts) {
      conflictCounts.set(conflict.concept, (conflictCounts.get(conflict.concept) ?? 0) + 1)
    }
    return c.json<RevenueDto>({
      currency: analysis.workspace.baseCurrency,
      metrics: metricsDto(analysis, REVENUE_METRICS),
      daily: analysis.current.revenue.daily,
      byConnection: analysis.current.revenue.byConnection,
      byProduct: analysis.current.revenue.byProduct,
      conflicts: [...conflictCounts].map(([concept, count]) => ({ concept, count })),
    })
  })

  app.get('/workspaces/:workspaceId/insights', async (c) => {
    const { repo } = await access(c)
    const analysis = await analysisFor(c, repo)
    return c.json<InsightsDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      insights: insightDtos(analysis),
    })
  })

  app.get('/workspaces/:workspaceId/data-quality', async (c) => {
    const { repo } = await access(c)
    return c.json<DataQualityDto>(dataQualityDto(await analysisFor(c, repo)))
  })

  app.get('/workspaces/:workspaceId/connections', async (c) => {
    const { repo } = await access(c)
    const [workspace, connections, records, jobs] = await Promise.all([
      repo.getWorkspace(),
      repo.listConnections(),
      repo.listRecords(),
      repo.listSyncJobs(),
    ])
    const latest = latestJobs(jobs)
    const at = now()
    const business = connections.filter(
      (conn) => conn.kind === 'business' && conn.health.status !== 'disconnected',
    )
    return c.json<ConnectionsDto>({
      businessSlots: { used: business.length, max: workspace.entitlements.maxBusinessConnections },
      connections: connections
        .filter((conn) => conn.health.status !== 'disconnected')
        .map((conn) => connectionDto(conn, records, at, latest.get(conn.id))),
    })
  })

  app.post('/workspaces/:workspaceId/connections/:connectionId/sync', async (c) => {
    const { repo } = await access(c, 'admin')
    const connection = await repo.getConnection(c.req.param('connectionId'))
    if (!connection || connection.health.status === 'disconnected')
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    if (!connection.capabilities.polling && !connection.capabilities.incrementalSync) {
      throw new HttpError(400, 'SYNC_NOT_SUPPORTED', 'errors.syncNotSupported')
    }
    const at = now().toISOString()
    // Repeated clicks while a sync is pending return the pending job instead of adding another.
    const { job, created } = await enqueueSyncJob(repo, {
      id: `manual_${randomUUID()}`,
      connectionId: connection.id,
      kind: 'incremental',
      at,
    })
    await repo.appendAudit({
      id: randomUUID(),
      actorId: c.get('userId'),
      action: 'manual_sync',
      targetType: 'connection',
      targetId: connection.id,
      at,
      details: { jobId: job.id, coalesced: !created },
    })
    if (created) options.onSyncEnqueued?.(repo.workspaceId)
    return c.json({ jobId: job.id, state: job.state }, 202)
  })

  registerSourceRoutes(app, {
    runtime: options.runtime,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
  })

  // Provider webhooks: authenticated by signature, never by session.
  app.post('/webhooks/:workspaceId/:connectionId', async (c) => {
    const body = await c.req.text()
    const headers: Record<string, string> = {}
    c.req.raw.headers.forEach((value, key) => (headers[key] = value))
    let repo: WorkspaceRepository
    try {
      repo = await store.forWorkspace(c.req.param('workspaceId'))
    } catch {
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    }
    const connection = await repo.getConnection(c.req.param('connectionId'))
    if (!connection || connection.health.status === 'disconnected')
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    try {
      const stats = await options.runtime.webhook(repo, connection.id, {
        headers,
        body,
        receivedAt: now().toISOString(),
      })
      return c.json({ accepted: stats.normalized, duplicates: stats.duplicates })
    } catch (err) {
      if (err instanceof ConnectorError && err.code === 'WEBHOOK_SIGNATURE_INVALID') {
        throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'errors.webhookSignature')
      }
      throw err
    }
  })

  app.post('/tracking/collect', async (c) => {
    const body = (await c.req.json().catch(() => null)) as {
      siteKey?: unknown
      events?: unknown
    } | null
    const siteKey = typeof body?.siteKey === 'string' ? body.siteKey : undefined
    const site = siteKey ? options.trackingSites.get(siteKey) : undefined
    if (!siteKey || !site || !Array.isArray(body?.events))
      throw new HttpError(400, 'INVALID_TRACKING_BATCH', 'errors.invalidTracking')
    const origin = c.req.header('origin')
    if (!origin || !site.allowedOrigins.includes(origin))
      throw new HttpError(403, 'TRACKING_ORIGIN_FORBIDDEN', 'errors.trackingOrigin')
    if (
      !trackingSiteLimiter.allow(siteKey) ||
      !trackingLimiter.allow(trackingClientKey(c, siteKey))
    )
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const raw = body.events.slice(0, MAX_TRACKING_EVENTS)
    const events: TrackingEvent[] = []
    for (const candidate of raw) {
      const event = parseTrackingEvent(candidate)
      if (event && event.site_key === siteKey) events.push(event)
    }
    if (events.length > 0) {
      const repo = await store.forWorkspace(site.workspaceId)
      await options.runtime.ingestTracking(repo, site.connectionId, events)
    }
    return c.json<TrackingAcceptedDto>(
      { accepted: events.length, rejected: body.events.length - events.length },
      202,
    )
  })

  return app
}

export type ApiApp = ReturnType<typeof createApp>
