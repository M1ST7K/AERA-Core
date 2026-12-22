import { randomUUID } from 'node:crypto'
import {
  AuthError,
  normalizeEmail,
  type AuthService,
  type AuthUser,
  type IssuedSession,
} from '@aera/auth'
import { parseTrackingEvent, type TrackingEvent } from '@aera/connector-aera-tracking'
import type { AmoTransport } from '@aera/connector-amocrm'
import type { TBankTransport } from '@aera/connector-tbank-tacq'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy, type RestTransport } from '@aera/connector-rest'
import { ConnectorError } from '@aera/connector-sdk'
import type {
  ApiErrorDto,
  AuthConfigDto,
  AuthSessionDto,
  ConnectionsDto,
  DashboardLayoutResponseDto,
  DashboardDto,
  DataQualityDto,
  FunnelDto,
  HealthDto,
  InsightsDto,
  KpiPreferenceDto,
  MeDto,
  RevenueDto,
  SourcesDto,
  CacBreakdownDto,
  SourceReconciliationDto,
  TrackingAcceptedDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import type { BootstrapWithOnboardingDto } from '@aera/contracts/bootstrap'
import {
  CALL_FOLLOWUP_LIMITS,
  isValidExpectedBusinessSources,
  isWorkspaceIndustry,
  isWorkspaceReportingPeriod,
  MVP_ENTITLEMENTS,
  normalizePhone,
  occupiesSourceSlot,
  PINNABLE_KPI_METRIC_KEYS,
  PINNED_KPI_LIMITS,
  resolveWorkspaceFreeze,
  workspacePermissionsForRole,
  workspaceRoleHasPermission,
  type BillingReader,
  type CanonicalRecord,
  type OnboardingReader,
  type Workspace,
  type WorkspacePermission,
  type WorkspaceRole,
  parseClientRiskRules,
  resolveClientRiskRules,
  type ClientRiskRules,
} from '@aera/domain'
import { enqueueSyncJob, type TenantStore, type WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { RECONCILIATION_THRESHOLD_LIMITS } from '@aera/metrics'
import {
  analyzeWorkspace,
  reconcileWorkspace,
  resolveUserKpis,
  structurallyUnavailable,
  type WorkspaceAnalysis,
} from '@aera/semantic-layer'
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
import {
  parseOverviewDashboardLayout,
  parsePinnedKpiKeys,
  withPinnedKpis,
} from './dashboard-layout'
import { registerAnalyticsExplorerRoutes, parseDimensionFilter } from './analytics-explorer'
import { registerSavedChartRoutes } from './saved-charts'
import { registerMetricCatalogRoutes } from './metric-catalog-routes'
import type { AskCrmReader } from './ask-aera-crm-facts'
import type { LoginEvent } from './login-alerts'
import { parsePeriods, PeriodError } from './period'
import { assertProductAccess, productAccessRequirementForMethod } from './product-access'
import {
  connectionDto,
  dataQualityDto,
  insightDtos,
  kpisDto,
  latestJobs,
  metricsDto,
  sourceRowDto,
  workspaceSummary,
} from './present'
import { ASK_VOICE_MAX_BYTES } from './ask-aera-voice'
import { RateLimiter } from './rate-limit'
import { registerAmoRoutes } from './amocrm'
import { registerOAuthRoutes, type OAuthRuntimeConfig } from './oauth'
import { registerPresetRoutes } from './presets'
import { registerWooCommerceKeyRoutes } from './woocommerce-keys'
import { registerSourceRoutes } from './sources'
import { registerTBankTacqRoutes } from './tbank-tacq-source'
import { registerTBankEacqRoutes } from './tbank-eacq-source'
import { registerFirstOfdFiscalRoutes } from './first-ofd-fiscal-routes'
import type { DrizzleFiscalEvidenceStore } from '@aera/db'
import { registerDirectAgencyRoutes } from './yandex-direct-agency'
import { registerSignalSuppressionRoutes } from './signal-suppression'
import { registerAuditLogRoutes } from './audit-log'
import { registerMediaPlanRoutes } from './media-plan'
import { registerCallScriptRoutes } from './call-script'
import { registerFollowupRoutes } from './followups'
import { registerPortfolioRoutes } from './portfolio'
import { registerCrmActionRoutes, type CrmActionStore } from './crm-actions'
import { registerCrmImportRoutes } from './crm-import'
import { registerMoyskladArchiveRoutes } from './moysklad-archive'
import type { CallRecordingQueue } from './call-analysis'
import { registerRevenueSourceRoutes } from './revenue-sources'
import { registerSalesRoutes, type SalesMail } from './sales-routes'
import { registerCustomerLifecycleRoutes } from './customer-lifecycle'
import type {
  DrizzleAskMoyskladNativeStore,
  DrizzleMoyskladReadStore,
  NativeRecordsStore,
  ServiceDeskStore,
} from '@aera/db'
import { httpErrorFromWork, registerWorkRoutes } from './work-routes'
import { WorkError } from '@aera/domain'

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

export type ApiOptions = {
  runtime: IntegrationRuntime
  /** Default-OFF: owner-only manual fiscal read; NEVER a payment source. */
  firstOfdFiscal?: { store: DrizzleFiscalEvidenceStore; apiOrigin: string }
  auth: AuthService
  /** When enabled, every bearer request must prove its original website device, not just the session's metadata. */
  quickAccessRequestProof?: (
    authorization: string | undefined,
    deviceProof: string | undefined,
    path: string,
    method: string,
  ) => Promise<void>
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
  /** Read-only onboarding/trial authority. UI callers never receive a write path. */
  onboarding?: OnboardingReader
  /**
   * Read-only commercial authority. With `onboarding` it freezes product data, syncs and
   * webhooks of a workspace whose trial ended without payment; absent in the offline demo.
   */
  billing?: BillingReader
  /** Outbound policy for user-configured REST sources; defaults to public HTTPS only. */
  restEgress?: EgressPolicy
  /** Test seam for amoCRM onboarding probes; production uses HTTPS to the account host. */
  amoTransport?: AmoTransport
  /** Test seam for catalog preset probes; production uses the hardened HTTP client. */
  restTransport?: RestTransport
  /** Test-only T-API terminal transport; production uses pinned bank origin. */
  tacqTransport?: TBankTransport
  /** Owner-approved encrypted MoySklad archive; absent means every archive route is disabled. */
  moyskladArchive?: DrizzleMoyskladReadStore
  /** Native CRM totals for the metric catalog (home widgets, reports, exports). */
  metricCrm?: AskCrmReader
  /** Separate owner consent for first-party reads of encrypted MoySklad native fields. */
  askMoyskladNative?: DrizzleAskMoyskladNativeStore
  /**
   * Core #348 reviewed CRM actions. Absent unless the server enables CRM writes
   * (`AERA_CRM_WRITES_ENABLED`); the routes then answer 503 CRM_ACTIONS_DISABLED.
   */
  crmActions?: CrmActionStore
  /** OAuth consent connect (ADR-017); absent when no OAuth application is configured. */
  oauth?: OAuthRuntimeConfig
  /** Help desk tickets and SLA; customer-lifecycle analytics reads ticket counts from it. */
  serviceDesk?: ServiceDeskStore
  /** Called after a successful password sign-in (sign-in alert email); must not throw. */
  onLogin?: (event: LoginEvent) => void
  /**
   * Real outbound mail transport. When absent, sales messages stay queued and are not
   * reported as sent.
   */
  salesMail?: SalesMail
  /** Recording links from telephony go to call analysis (production only). */
  callRecordings?: CallRecordingQueue
  /**
   * Native CRM store. Imported contacts, companies and deals are projected here so tasks,
   * notes and search share one record with the records cabinet.
   */
  nativeRecords?: NativeRecordsStore
}

/** Workspace routes (after `/workspaces/:id`) that a frozen workspace may not use. */
const FROZEN_ROUTES: ReadonlyArray<readonly [string, RegExp]> = [
  [
    'GET',
    /^\/(dashboard|funnel|sources|revenue|revenue-sources|insights|data-quality|connections)$/,
  ],
  ['*', /^\/analytics(\/.*)?$/],
  ['*', /^\/automation(\/.*)?$/],
  ['*', /^\/sales-operations$/],
  ['*', /^\/customer-lifecycle(\/.*)?$/],
  ['*', /^\/commerce(\/.*)?$/],
  [
    '*',
    /^\/(tasks|notes|activities|search|imports|exports|duplicates|bulk|attachments|views)(\/.*)?$/,
  ],
  [
    '*',
    /^\/(custom-objects|permission-sets|datasets|dataset-exports|extensions|sso|automations|content)(\/.*)?$/,
  ],
  ['GET', /^\/connections\/[^/]+$/],
  // Stored native provider fields remain a product feature even for an owner;
  // frozen subscriptions must not bypass the same read/write entitlement gate.
  ['*', /^\/connections\/[^/]+\/moysklad\/archive\/ask-fields(?:\/.*)?$/],
  ['*', /^\/connections\/[^/]+\/(sync|recover|credentials|config|mapping|mapping\/preview)$/],
  [
    'POST',
    /^\/sources\/(rest|rest\/sample|rest\/validate|presets\/[^/]+|oauth\/[^/]+\/start|amocrm|amocrm\/test)$/,
  ],
  ['POST', /^\/records(\/|$)/],
  ['PATCH', /^\/records(\/|$)/],
  ['DELETE', /^\/records(\/|$)/],
  ['POST', /^\/crm(\/|$)/],
  ['POST', /^\/inbox(\/|$)/],
  ['PATCH', /^\/inbox(\/|$)/],
  ['DELETE', /^\/inbox(\/|$)/],
  ['POST', /^\/mail(\/|$)/],
  ['PUT', /^\/sales-plans$/],
  ['POST', /^\/calendar(\/|$)/],
  ['PATCH', /^\/calendar(\/|$)/],
  ['PUT', /^\/calendar(\/|$)/],
  ['POST', /^\/sequences(\/|$)/],
  ['PUT', /^\/sequences(\/|$)/],
  ['DELETE', /^\/mail(\/|$)/],
  ['POST', /^\/telephony\/call$/],
  ['PUT', /^\/telephony\/extensions(\/|$)/],
  ['PATCH', /^\/crm(\/|$)/],
  ['DELETE', /^\/crm(\/|$)/],
  ['POST', /^\/service(\/|$)/],
  ['PATCH', /^\/service(\/|$)/],
  ['DELETE', /^\/service(\/|$)/],
  ['POST', /^\/access(\/|$)/],
  ['PATCH', /^\/access(\/|$)/],
  ['PUT', /^\/access(\/|$)/],
  ['DELETE', /^\/access(\/|$)/],
  ['POST', /^\/call-analysis(\/|$)/],
  ['DELETE', /^\/call-analysis(\/|$)/],
  ['POST', /^\/ask-aera\/voice(\/|$)/],
]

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

/**
 * Forwarding headers are client-controlled unless a trusted proxy overwrites them, so this key
 * only narrows the limit; the per-site ceiling below is what spoofed headers cannot bypass.
 */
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
  // Registration performs memory-hard password hashing. Bound repeated-email abuse without
  // rejecting unrelated genuine sign-ups after only 30 global attempts in five minutes.
  // A deliberately coarse high-volume ceiling still bounds random-email CPU exhaustion; it
  // cannot be bypassed via spoofed headers. Distributed identity-abuse prevention is separate.
  const registrationEmailLimiter = new RateLimiter(now, 5, 15 * 60_000)
  const registrationGlobalLimiter = new RateLimiter(now, 240, 5 * 60_000, 1)
  const trackingLimiter = new RateLimiter(now, 600, 60_000)
  const trackingSiteLimiter = new RateLimiter(now, 6_000, 60_000)
  const startedAt = now().getTime()
  const app = new Hono<Env>().basePath('/v1')

  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID())
    await next()
    c.header('x-request-id', c.get('requestId'))
  })
  app.use('*', async (c, next) => {
    await options.quickAccessRequestProof?.(
      c.req.header('authorization'),
      c.req.header('x-aera-device-proof'),
      c.req.path,
      c.req.method,
    )
    await next()
  })
  app.use(
    '*',
    secureHeaders({
      // The desktop (Tauri / Vite) calls this API from another origin. CORP:same-origin
      // would make fetch() fail even when CORS allows the Origin.
      crossOriginResourcePolicy: false,
    }),
  )
  app.use('*', async (c, next) => {
    if (c.req.method === 'POST' && /\/(imports|attachments)$/.test(c.req.path)) return next()
    // A CRM file import carries the file as base64 (up to 5 000 rows); the route sets its own limit.
    if (
      c.req.method === 'POST' &&
      /\/records\/(contacts|companies|deals)\/import$/.test(c.req.path)
    )
      return bodyLimit({
        maxSize: 6 * 1024 * 1024,
        onError: () => {
          throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'errors.payloadTooLarge')
        },
      })(c, next)
    return bodyLimit({
      maxSize:
        c.req.method === 'POST' && /\/workspaces\/[^/]+\/call-analysis$/.test(c.req.path)
          ? 26 * 1024 * 1024
          : c.req.method === 'POST' && /\/ask-aera\/voice\/transcribe$/.test(c.req.path)
            ? ASK_VOICE_MAX_BYTES
            : // One file to a Wazzup chat: up to 2 MB, sent as base64 (checklist 16).
              c.req.method === 'POST' &&
                /\/inbox\/conversations\/wlchat_[A-Za-z0-9_-]+\/messages$/.test(c.req.path)
              ? 3 * 1024 * 1024
              : 256 * 1024,
      onError: () => {
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'errors.payloadTooLarge')
      },
    })(c, next)
  })
  // The public tracking intake accepts any origin but never credentials.
  app.use(
    '/tracking/*',
    cors({ origin: '*', allowMethods: ['POST'], allowHeaders: ['content-type'], maxAge: 86_400 }),
  )
  app.use('*', async (c, next) => {
    if (
      c.req.path.startsWith('/v1/tracking/') ||
      c.req.path.startsWith('/v1/public/forms/') ||
      c.req.path.startsWith('/v1/public/chat/') ||
      c.req.path.startsWith('/v1/public/help/') ||
      c.req.path.startsWith('/v1/public/surveys/')
    )
      return next()
    return cors({
      origin: (origin) => (options.corsOrigins.includes(origin) ? origin : null),
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
      allowHeaders: [
        'authorization',
        'content-type',
        'x-aera-client',
        'x-aera-voice-consent',
        'idempotency-key',
        'x-aera-record-origin',
        'x-aera-record-confirmed',
        'x-aera-contract-version',
      ],
      exposeHeaders: ['x-request-id'],
      maxAge: 600,
    })(c, next)
  })

  app.onError((err, c) => {
    const requestId = c.get('requestId') ?? 'unknown'
    const http =
      err instanceof WorkError
        ? httpErrorFromWork(err)
        : err instanceof AuthError
          ? httpErrorFromAuth(err)
          : err
    if (http instanceof HttpError) {
      return c.json<ApiErrorDto>(
        {
          error: {
            code: http.code,
            messageKey: http.messageKey,
            requestId,
            ...(http.fields ? { fields: http.fields } : {}),
            ...(http.requiredPermission ? { requiredPermission: http.requiredPermission } : {}),
          },
        },
        http.status,
      )
    }
    // Error messages or raw stacks may contain credentials or personal data.
    // Keep only an allowlisted source filename, line and column for TypeError.
    const safeFrames =
      err instanceof TypeError
        ? (err.stack ?? '')
            .split('\n')
            .slice(1, 6)
            .flatMap((frame) => {
              const location = frame.match(
                /([A-Za-z0-9_.-]+\.(?:[cm]?js|ts)):(\d{1,7}):(\d{1,7})\)?\s*$/,
              )
              return location ? [location.slice(1).join(':')] : []
            })
            .join(',')
        : ''
    const path = c.req.path
    const knownRoute =
      path === '/v1/sources/oauth/airtable/select-batch'
        ? 'airtable.batch'
        : path === '/v1/sources/oauth/airtable/select'
          ? 'airtable.select'
          : path === '/v1/sources/oauth/airtable/complete'
            ? 'airtable.complete'
            : path.startsWith('/v1/sources/oauth/airtable/discovery/')
              ? 'airtable.discovery'
              : path === '/v1/sources/oauth/yandex-direct/complete'
                ? 'direct.complete'
                : ''
    console.error(
      `[api] ${requestId} unhandled`,
      err instanceof Error ? err.name : 'unknown',
      ...(knownRoute ? [knownRoute] : []),
      ...(safeFrames ? [safeFrames] : []),
    )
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

  /** Membership + permission are resolved server-side; frontend guards are never security. */
  const access = async (
    c: Context<Env>,
    permission: WorkspacePermission = 'workspace.read',
  ): Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }> => {
    const userId = await requireUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await store.listMemberships(userId)).find(
      (m) => m.workspaceId === workspaceId,
    )
    if (!membership || !workspaceId || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', undefined, permission)
    const repo = await store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, role: membership.role }
  }

  const frozen = async (workspaceId: string) =>
    options.billing && options.onboarding
      ? resolveWorkspaceFreeze(workspaceId, {
          billing: options.billing,
          onboarding: options.onboarding,
          now: now(),
        })
      : null

  // Product data and source changes of a frozen workspace are commercial-access guarded after
  // active tenant/RBAC authorization; account, team, billing and deleting a source stay open.
  app.use('/workspaces/:workspaceId/*', async (c, next) => {
    const workspaceId = c.req.param('workspaceId')
    const rest = c.req.path.slice(
      c.req.path.indexOf(`/workspaces/${workspaceId}`) + `/workspaces/${workspaceId}`.length,
    )
    const gated = FROZEN_ROUTES.some(
      ([method, pattern]) => (method === '*' || method === c.req.method) && pattern.test(rest),
    )
    if (!gated || !options.billing || !options.onboarding) return next()
    await access(c)
    const decision = await frozen(workspaceId)
    if (decision?.frozen)
      assertProductAccess(decision.access, productAccessRequirementForMethod(c.req.method))
    return next()
  })

  const onboardingProjection = async (
    workspaceId: string,
  ): Promise<BootstrapWithOnboardingDto['onboarding']> => {
    if (!options.onboarding) return null
    const workspace = await options.onboarding.getWorkspaceOnboarding(workspaceId)
    if (!workspace) return null

    const workspaceGrant = await options.onboarding.getTrialGrantForWorkspace(workspaceId)
    if (workspaceGrant) {
      return {
        workspace,
        trial: {
          status:
            new Date(workspaceGrant.expiresAt).getTime() > now().getTime() ? 'active' : 'expired',
          grant: workspaceGrant,
        },
      }
    }

    const granteeGrant = await options.onboarding.getTrialGrantForGrantee(workspace.granteeUserId)
    return {
      workspace,
      trial: {
        status: granteeGrant ? 'consumed_elsewhere' : 'eligible',
        grant: null,
      },
    }
  }

  const analysisFor = async (
    c: Context<Env>,
    repo: WorkspaceRepository,
    records?: CanonicalRecord[],
  ): Promise<WorkspaceAnalysis> => {
    const workspace = await repo.getWorkspace()
    const at = now()
    try {
      const periods = parsePeriods(c.req.query(), at, workspace.entitlements.historyDays)
      const filters = parseDimensionFilter(c.req.query())
      return await analyzeWorkspace(repo, {
        ...periods,
        now: at,
        ...(filters ? { filters } : {}),
        ...(records ? { records } : {}),
      })
    } catch (err) {
      if (err instanceof PeriodError)
        throw new HttpError(400, 'INVALID_PERIOD', 'errors.invalidPeriod')
      throw err
    }
  }

  app.get('/health', (c) =>
    c.json<HealthDto>({
      status: 'ok',
      version: API_BUILD_VERSION,
      commitSha: options.buildSha ?? null,
      uptimeSeconds: Math.round((now().getTime() - startedAt) / 1000),
    }),
  )

  // Public synthetic fixture for the Universal REST wizard. It exposes no tenant data, secrets,
  // credentials or identifiers from production storage and is safe to use as an end-to-end smoke source.
  app.get('/self-test/orders', (c) =>
    c.json({
      source: 'aera-self-test',
      synthetic: true,
      items: selfTestOrders(now()),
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
    const code = stringField(body, 'code', { max: 32, optional: true })
    const context = clientLabel(c)
    const { user, session } = await auth.login(
      { email, password, ...(code ? { code } : {}) },
      context,
    )
    options.onLogin?.({
      userId: user.id,
      email: user.email,
      displayName: user.displayName,
      context,
      at: now(),
    })
    return c.json<AuthSessionDto>(sessionDto(user, session))
  })

  const refreshLimiter = new RateLimiter(now, 60, 15 * 60_000)

  app.post('/auth/refresh', async (c) => {
    const body = await jsonObject(c)
    const token = stringField(body, 'refreshToken', { max: 512 })
    if (token && !refreshLimiter.allow(`refresh:${token.slice(0, 24)}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const session = await auth.refresh(token)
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

  app.get('/bootstrap', async (c) => {
    const userId = await requireUser(c)
    const user = await auth.store.getUser(userId)
    if (!user) throw new AuthError('UNAUTHENTICATED')

    const memberships = (await store.listMemberships(userId))
      .filter((membership) => membership.status === 'active')
      .sort(
        (a, b) =>
          (a.joinedAt ?? a.createdAt).localeCompare(b.joinedAt ?? b.createdAt) ||
          a.workspaceId.localeCompare(b.workspaceId),
      )
    const candidates = (
      await Promise.all(
        memberships.map(async (membership) => {
          const workspace = await (await store.forWorkspace(membership.workspaceId)).getWorkspace()
          return { membership, workspace }
        }),
      )
    ).filter(({ workspace }) => (workspace.status ?? 'active') === 'active')
    const organizations = candidates.map(({ membership, workspace }) =>
      workspaceSummary(workspace, membership.role),
    )

    const requested = c.req.query('workspaceId')
    const selected = requested
      ? candidates.find(({ membership }) => membership.workspaceId === requested)
      : candidates[0]
    if (requested && !selected)
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')

    if (!selected) {
      return c.json<BootstrapWithOnboardingDto>({
        user: { id: user.id, email: user.email, displayName: user.displayName },
        state: 'WORKSPACE_REQUIRED',
        organizations,
        organization: null,
        membership: null,
        entitlements: null,
        subscription: null,
        onboarding: null,
        notifications: null,
      })
    }

    const { membership, workspace } = selected
    const onboarding = await onboardingProjection(workspace.id)
    return c.json<BootstrapWithOnboardingDto>({
      user: { id: user.id, email: user.email, displayName: user.displayName },
      state: 'WORKSPACE_READY',
      organizations,
      organization: workspaceSummary(workspace, membership.role),
      membership: {
        id: membership.id,
        workspaceId: membership.workspaceId,
        userId: membership.userId,
        role: membership.role,
        status: membership.status,
        invitedAt: membership.invitedAt,
        joinedAt: membership.joinedAt,
        permissions: [...workspacePermissionsForRole(membership.role)],
      },
      entitlements: { ...workspace.entitlements },
      subscription: null,
      onboarding,
      notifications: null,
    })
  })

  app.get('/me', async (c) => {
    const userId = await requireUser(c)
    const memberships = (await store.listMemberships(userId)).filter(
      (membership) => membership.status === 'active',
    )
    const workspaces = (
      await Promise.all(
        memberships.map(async (membership) => ({
          membership,
          workspace: await (await store.forWorkspace(membership.workspaceId)).getWorkspace(),
        })),
      )
    )
      .filter(({ workspace }) => (workspace.status ?? 'active') === 'active')
      .map(({ membership, workspace }) => workspaceSummary(workspace, membership.role))
    const user = await auth.store.getUser(userId)
    return c.json<MeDto>({
      user: { id: userId, email: user?.email ?? null, displayName: user?.displayName ?? userId },
      workspaces,
    })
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
      status: 'active',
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
    const { repo, role } = await access(c, 'workspace.update')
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
    // Company settings: a known key sets the choice, null clears it.
    const industry = body['industry']
    if (industry !== undefined && industry !== null && !isWorkspaceIndustry(industry))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { industry: 'INVALID' })
    const reportingPeriod = body['reportingPeriod']
    if (
      reportingPeriod !== undefined &&
      reportingPeriod !== null &&
      !isWorkspaceReportingPeriod(reportingPeriod)
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        reportingPeriod: 'INVALID',
      })
    const threshold = body['reconciliationThresholdPercent']
    if (
      threshold !== undefined &&
      threshold !== null &&
      !(
        Number.isInteger(threshold) &&
        (threshold as number) >= RECONCILIATION_THRESHOLD_LIMITS.min &&
        (threshold as number) <= RECONCILIATION_THRESHOLD_LIMITS.max
      )
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        reconciliationThresholdPercent: 'OUT_OF_RANGE',
      })
    const thresholdPatch =
      threshold !== undefined ? { reconciliationThresholdPercent: threshold as number | null } : {}
    const followupHours = body['callFollowupHours']
    if (
      followupHours !== undefined &&
      followupHours !== null &&
      !(
        Number.isInteger(followupHours) &&
        (followupHours as number) >= CALL_FOLLOWUP_LIMITS.minHours &&
        (followupHours as number) <= CALL_FOLLOWUP_LIMITS.maxHours
      )
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        callFollowupHours: 'OUT_OF_RANGE',
      })
    const excludedRaw = body['callFollowupExcludedPhones']
    let excludedPhones: string[] | undefined
    if (excludedRaw !== undefined) {
      const keys = Array.isArray(excludedRaw) ? excludedRaw.map(normalizePhone) : [null]
      if (keys.length > CALL_FOLLOWUP_LIMITS.maxExcludedPhones || keys.some((key) => key === null))
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          callFollowupExcludedPhones: 'INVALID',
        })
      excludedPhones = [...new Set(keys as string[])]
    }
    const rulesRaw = body['clientRiskRules']
    let clientRiskRules: ClientRiskRules | null | undefined
    if (rulesRaw === null) clientRiskRules = null
    else if (rulesRaw !== undefined) {
      const current = await repo.getWorkspace()
      const parsed = parseClientRiskRules(rulesRaw, resolveClientRiskRules(current.clientRiskRules))
      if ('field' in parsed)
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          [`clientRiskRules.${parsed.field}`]: 'INVALID',
        })
      clientRiskRules = parsed.rules
    }
    const updated = await repo.updateWorkspace({
      ...(name !== undefined ? { name } : {}),
      ...(expected !== undefined ? { expectedBusinessSources: expected as number } : {}),
      ...(industry !== undefined ? { industry } : {}),
      ...(reportingPeriod !== undefined ? { reportingPeriod } : {}),
      ...thresholdPatch,
      ...(followupHours !== undefined ? { callFollowupHours: followupHours as number | null } : {}),
      ...(excludedPhones !== undefined ? { callFollowupExcludedPhones: excludedPhones } : {}),
      ...(clientRiskRules !== undefined ? { clientRiskRules } : {}),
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
        ...(industry !== undefined ? { industry } : {}),
        ...(reportingPeriod !== undefined ? { reportingPeriod } : {}),
        ...thresholdPatch,
      },
    })
    return c.json<WorkspaceSummaryDto>(workspaceSummary(updated, role))
  })

  app.get('/workspaces/:workspaceId/dashboard-layouts/overview', async (c) => {
    const { repo } = await access(c, 'dashboard.layout.manage')
    const userId = c.get('userId')
    const layout = await repo.getDashboardLayout(userId, 'overview')
    return c.json<DashboardLayoutResponseDto>({ layout: layout ?? null })
  })

  app.put('/workspaces/:workspaceId/dashboard-layouts/overview', async (c) => {
    const { repo } = await access(c, 'dashboard.layout.manage')
    const body: unknown = await c.req.json().catch(() => undefined)
    const parsed = parseOverviewDashboardLayout(body)
    const layout = await repo.saveDashboardLayout(c.get('userId'), {
      ...parsed,
      updatedAt: null,
    })
    return c.json<DashboardLayoutResponseDto>({ layout })
  })

  const kpiPreference = async (
    c: Context<Env>,
    repo: WorkspaceRepository,
  ): Promise<KpiPreferenceDto> => {
    const analysis = await analysisFor(c, repo)
    const resolved = await resolveUserKpis(repo, c.get('userId'), analysis)
    const pinned = new Set(resolved.pinned)
    return {
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      mode: resolved.mode,
      pinned: resolved.pinned,
      keys: resolved.keys,
      filled: resolved.filled,
      dropped: resolved.dropped,
      options: PINNABLE_KPI_METRIC_KEYS.map((key) => {
        const metric = analysis.current.metrics[key]
        const available = !structurallyUnavailable(metric)
        return {
          key,
          unit: metric.unit,
          available,
          ...(!available && metric.unavailableReason
            ? { unavailableReason: metric.unavailableReason }
            : {}),
          pinned: pinned.has(key),
        }
      }),
      limits: { min: PINNED_KPI_LIMITS.min, max: PINNED_KPI_LIMITS.max },
      kpis: kpisDto(analysis, resolved.keys),
    }
  }

  app.get('/workspaces/:workspaceId/kpi-preference', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    return c.json<KpiPreferenceDto>(await kpiPreference(c, repo))
  })

  app.put('/workspaces/:workspaceId/kpi-preference', async (c) => {
    const { repo } = await access(c, 'dashboard.layout.manage')
    const body: unknown = await c.req.json().catch(() => undefined)
    const metricKeys = parsePinnedKpiKeys(body)
    const userId = c.get('userId')
    const layout = await repo.getDashboardLayout(userId, 'overview')
    await repo.saveDashboardLayout(userId, {
      ...withPinnedKpis(layout, metricKeys),
      updatedAt: null,
    })
    return c.json<KpiPreferenceDto>(await kpiPreference(c, repo))
  })

  app.delete('/workspaces/:workspaceId/kpi-preference', async (c) => {
    const { repo } = await access(c, 'dashboard.layout.manage')
    const userId = c.get('userId')
    const layout = await repo.getDashboardLayout(userId, 'overview')
    if (layout) {
      await repo.saveDashboardLayout(userId, { ...withPinnedKpis(layout, null), updatedAt: null })
    }
    return c.json<KpiPreferenceDto>(await kpiPreference(c, repo))
  })

  app.get('/workspaces/:workspaceId/dashboard', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    const [records, jobs] = await Promise.all([repo.listRecords(), repo.listSyncJobs()])
    const latest = latestJobs(jobs)
    const at = now()
    return c.json<DashboardDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      workspace: workspaceSummary(analysis.workspace, role),
      kpis: kpisDto(analysis, (await resolveUserKpis(repo, c.get('userId'), analysis)).keys),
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
      ...(analysis.limitations.length > 0 ? { limitations: analysis.limitations } : {}),
    })
  })

  app.get('/workspaces/:workspaceId/funnel', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    return c.json<FunnelDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      stages: analysis.current.funnel,
      metrics: metricsDto(analysis, FUNNEL_METRICS),
      ...(analysis.limitations.length > 0 ? { limitations: analysis.limitations } : {}),
    })
  })

  app.get('/workspaces/:workspaceId/sources', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    const [coverage] = metricsDto(analysis, ['revenue_attribution_coverage'])
    return c.json<SourcesDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      rows: analysis.current.sources.map(sourceRowDto),
      coverage: coverage!,
      ...(analysis.limitations.length > 0 ? { limitations: analysis.limitations } : {}),
    })
  })

  app.get('/workspaces/:workspaceId/analytics/cac', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    return c.json<CacBreakdownDto>({
      ...analysis.current.cac,
      currency: analysis.workspace.baseCurrency,
      metric: metricsDto(analysis, ['cac'])[0]!,
      ...(analysis.limitations.length > 0 ? { limitations: analysis.limitations } : {}),
    })
  })

  app.get('/workspaces/:workspaceId/reconciliation', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const raw = c.req.query('offset')
    const offset = raw === undefined ? 1 : Number(raw)
    if (!Number.isInteger(offset) || offset < 0 || offset > 12)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { offset: 'OUT_OF_RANGE' })
    return c.json<SourceReconciliationDto>(await reconcileWorkspace(repo, { now: now(), offset }))
  })

  app.get('/workspaces/:workspaceId/revenue', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    const conflictCounts = new Map<string, number>()
    for (const conflict of analysis.current.resolution.conflicts) {
      conflictCounts.set(conflict.concept, (conflictCounts.get(conflict.concept) ?? 0) + 1)
    }
    return c.json<RevenueDto>({
      currency: analysis.workspace.baseCurrency,
      metrics: metricsDto(analysis, REVENUE_METRICS),
      period: analysis.current.period,
      daily: analysis.current.revenue.daily,
      dailyLocal: analysis.current.revenue.dailyLocal,
      dailyTimeZone: analysis.current.revenue.dailyTimeZone,
      byConnection: analysis.current.revenue.byConnection,
      byProduct: analysis.current.revenue.byProduct,
      conflicts: [...conflictCounts].map(([concept, count]) => ({ concept, count })),
      ...(analysis.limitations.length > 0 ? { limitations: analysis.limitations } : {}),
    })
  })

  app.get('/workspaces/:workspaceId/insights', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    return c.json<InsightsDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      insights: insightDtos(analysis),
    })
  })

  app.get('/workspaces/:workspaceId/data-quality', async (c) => {
    const { repo } = await access(c, 'analytics.read')
    return c.json<DataQualityDto>(dataQualityDto(await analysisFor(c, repo)))
  })

  app.get('/workspaces/:workspaceId/connections', async (c) => {
    const { repo } = await access(c, 'integrations.read')
    const [workspace, connections, records, jobs] = await Promise.all([
      repo.getWorkspace(),
      repo.listConnections(),
      repo.listRecords(),
      repo.listSyncJobs(),
    ])
    const latest = latestJobs(jobs)
    const at = now()
    // Same rule as the slot check on connect: payment-only sources take no slot.
    const used = connections.filter(
      (conn) => occupiesSourceSlot(conn) && conn.health.status !== 'disconnected',
    ).length
    return c.json<ConnectionsDto>({
      businessSlots: { used, max: workspace.entitlements.maxBusinessConnections },
      connections: connections
        .filter((conn) => conn.health.status !== 'disconnected')
        .map((conn) => connectionDto(conn, records, at, latest.get(conn.id))),
    })
  })

  app.post('/workspaces/:workspaceId/connections/:connectionId/sync', async (c) => {
    const { repo } = await access(c, 'integrations.manage')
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

  const oauthClients = options.oauth?.clients
  const oauthDeps = {
    ...(oauthClients ? { oauthClients } : {}),
    ...(oauthClients?.amocrm ? { amoOAuth: oauthClients.amocrm } : {}),
  }

  registerWorkRoutes(app, {
    store,
    requireUser,
    now,
    ...(options.nativeRecords ? { nativeRecords: options.nativeRecords } : {}),
  })

  registerSourceRoutes(app, {
    runtime: options.runtime,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
    // Reconnecting a catalog source probes the provider through the same seam as creating it.
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...oauthDeps,
  })
  // T-API trading grants are independent of bank statement grants.
  // Owner intake stays OFF until authorized first-read/financial acceptance.
  registerTBankTacqRoutes(app, {
    runtime: options.runtime,
    access,
    now,
    ...(options.tacqTransport ? { tacqTransport: options.tacqTransport } : {}),
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
  })
  // Default-OFF: merchant password can authorize bank-side writes.
  registerTBankEacqRoutes(app, { runtime: options.runtime, now, access })
  if (options.firstOfdFiscal)
    registerFirstOfdFiscalRoutes(app, {
      ...options.firstOfdFiscal,
      access,
      now,
    })
  registerRevenueSourceRoutes(app, { access, now })
  registerSignalSuppressionRoutes(app, { access, now })
  registerAuditLogRoutes(app, { access })
  registerMediaPlanRoutes(app, { access, now })
  registerCallScriptRoutes(app, { access, now })
  registerFollowupRoutes(app, { access, now })
  registerPortfolioRoutes(app, {
    tenants: store,
    requireUser,
    isFrozen: async (workspaceId) => Boolean((await frozen(workspaceId))?.frozen),
    now,
  })
  registerDirectAgencyRoutes(app, {
    runtime: options.runtime,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...oauthDeps,
  })

  if (options.moyskladArchive) {
    registerMoyskladArchiveRoutes(app, {
      store: options.moyskladArchive,
      ...(options.askMoyskladNative ? { askNativeStore: options.askMoyskladNative } : {}),
      runtime: options.runtime,
      restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
      now,
      access,
      ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    })
  }

  registerCrmActionRoutes(app, {
    runtime: options.runtime,
    store: options.crmActions,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...(oauthClients ? { oauthClients } : {}),
  })

  registerCrmImportRoutes(app, {
    runtime: options.runtime,
    records: options.nativeRecords,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...(oauthClients ? { oauthClients } : {}),
  })

  registerAmoRoutes(app, {
    runtime: options.runtime,
    now,
    access,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...oauthDeps,
  })

  registerPresetRoutes(app, {
    runtime: options.runtime,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    requireUser,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...oauthDeps,
  })

  registerWooCommerceKeyRoutes(app, {
    runtime: options.runtime,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    requireUser,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
    ...oauthDeps,
  })

  registerOAuthRoutes(app, {
    runtime: options.runtime,
    restEgress: options.restEgress ?? DEFAULT_EGRESS_POLICY,
    now,
    access,
    requireUser,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
    ...(options.amoTransport ? { amoTransport: options.amoTransport } : {}),
    ...(options.restTransport ? { restTransport: options.restTransport } : {}),
    ...(options.oauth ? { oauth: options.oauth } : {}),
    ...oauthDeps,
  })

  registerAnalyticsExplorerRoutes(app, { access, now, analysisFor })
  registerSavedChartRoutes(app, { access, now })
  registerMetricCatalogRoutes(app, {
    access,
    now,
    analysisFor,
    ...(options.metricCrm ? { crm: options.metricCrm } : {}),
    ...(options.moyskladArchive ? { products: options.moyskladArchive } : {}),
  })

  // Provider webhooks: authenticated by signature, never by session.
  app.post('/webhooks/:workspaceId/:connectionId', async (c) => {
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
    // A kill switch disables both NEW and already registered merchant notifications.
    if (
      connection.providerKey === 'tbank-eacq' &&
      process.env.AERA_TBANK_EACQ_MERCHANT_READ_ENABLED !== 'true'
    )
      throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    // Read internet-acquiring notifications with a bounded stream before JSON buffering.
    let body: string
    if (connection.providerKey === 'tbank-eacq') {
      const reader = c.req.raw.body?.getReader()
      if (!reader) throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
      const chunks: Buffer[] = []
      let size = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > 16 * 1024) {
          await reader.cancel().catch(() => undefined)
          throw new HttpError(413, 'VALIDATION_FAILED', 'errors.validation')
        }
        chunks.push(Buffer.from(value))
      }
      body = Buffer.concat(chunks).toString('utf8')
    } else {
      body = await c.req.text()
    }
    // A frozen workspace takes no new data. Answer like an empty delivery so the provider keeps
    // the subscription and does not learn the commercial state.
    if ((await frozen(repo.workspaceId))?.frozen) return c.json({ accepted: 0, duplicates: 0 })
    try {
      const stats = await options.runtime.webhook(repo, connection.id, {
        headers,
        body,
        receivedAt: now().toISOString(),
      })
      if (connection.providerKey === 'tbank-eacq') return c.text('OK', 200)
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

  registerSalesRoutes(app, {
    access,
    openWorkspace: (workspaceId) => store.forWorkspace(workspaceId),
    now,
    isFrozen: async (workspaceId) => Boolean((await frozen(workspaceId))?.frozen),
    ...(options.salesMail ? { mail: options.salesMail } : {}),
    ...(options.callRecordings ? { recordings: options.callRecordings } : {}),
  })
  registerCustomerLifecycleRoutes(app, {
    store,
    now,
    ...(options.serviceDesk ? { desk: options.serviceDesk } : {}),
    access: async (c, permission) => {
      const result = await access(c, permission)
      return { repo: result.repo }
    },
  })

  return app
}

export type ApiApp = ReturnType<typeof createApp>
