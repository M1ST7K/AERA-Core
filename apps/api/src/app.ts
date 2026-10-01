import { randomBytes, randomUUID } from 'node:crypto'
import {
  BillingCatalogError,
  BillingFoundationService,
  PaymentConflictError,
  PaymentProviderUnconfiguredError,
  PaymentService,
  PaymentValidationError,
  PaymentWebhookInvalidError,
  canonicalMemoryBillingRepository,
  memoryPaymentRepository,
  unconfiguredPaymentProvider,
} from '@aera/billing'
import {
  AuthError,
  hashToken,
  isValidEmail,
  normalizeEmail,
  type AuthService,
  type AuthUser,
  type IssuedSession,
  type PlatformRole,
} from '@aera/auth'
import { parseTrackingEvent, type TrackingEvent } from '@aera/connector-aera-tracking'
import { DEFAULT_EGRESS_POLICY, type EgressPolicy } from '@aera/connector-rest'
import { ConnectorError } from '@aera/connector-sdk'
import type {
  AdminEntitlementRefreshDto,
  AdminIntegrationDisableDto,
  AdminSearchDto,
  AdminSyncRetryDto,
  AdminTemporaryEntitlementDto,
  AdminTrialExtensionDto,
  AdminUserDetailDto,
  AdminWebhookRetryDto,
  AdminWorkspaceDetailDto,
  AdminWorkspaceStatusChangeDto,
  ApiErrorDto,
  AuthAcceptedDto,
  AuthConfigDto,
  AuthSessionDto,
  AuthSessionsDto,
  BootstrapDto,
  BillingPaymentsDto,
  BillingSummaryDto,
  BillingCheckoutDto,
  BillingSubscriptionChangeDto,
  BillingChangePlanDto,
  BillingCheckoutCreateDto,
  ConnectionsDto,
  DashboardLayoutResponseDto,
  DashboardDto,
  DataQualityDto,
  EntitlementsDto,
  AcceptWorkspaceInviteDto,
  CreateWorkspaceInviteDto,
  TeamDto,
  TeamMemberDto,
  UpdateTeamMemberDto,
  WorkspaceInviteAcceptedDto,
  WorkspaceInviteCreatedDto,
  EmailChangeConfirmDto,
  EmailChangeRequestDto,
  PasswordChangeDto,
  UpdateProfileDto,
  UserDto,
  FunnelDto,
  HealthDto,
  InsightsDto,
  MeDto,
  NotificationListDto,
  NotificationPreferencesDto,
  UpdateNotificationPreferenceDto,
  OnboardingProgressDto,
  PricingCatalogDto,
  RegistrationResultDto,
  RevenueDto,
  SourcesDto,
  SubscriptionSnapshotDto,
  TrackingAcceptedDto,
  TrialSnapshotDto,
  VerifyEmailResultDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import {
  BILLING_PERIODS,
  BOOLEAN_ENTITLEMENT_KEYS,
  CRM_EXTRA_SLOT_OPTIONS,
  NUMBER_ENTITLEMENT_KEYS,
  PLAN_CODES,
  isValidExpectedBusinessSources,
  MVP_ENTITLEMENTS,
  TRIAL_INELIGIBLE,
  TRIAL_NOT_STARTED,
  trialEndsAt,
  trialSnapshot,
  workspacePermissionsForRole,
  workspaceRoleHasPermission,
  type EntitlementKey,
  type Workspace,
  type WorkspacePermission,
  type WorkspaceRole,
} from '@aera/domain'
import {
  EntitlementDeniedError,
  EntitlementService,
  ManualEntitlementReductionError,
  MemoryEntitlementRepository,
  limit,
  requireEnabled,
  requireWithinLimit,
  requireWriteAccess,
} from '@aera/entitlements'
import {
  WorkspaceNotFoundError,
  enqueueSyncJob,
  type TenantStore,
  type WorkspaceRepository,
} from '@aera/ingestion'
import {
  MemoryNotificationRepository,
  NOTIFICATION_TYPES,
  NotificationPreferenceError,
  NotificationService,
  notificationIsMandatory,
  type Notification,
  type NotificationType,
} from '@aera/notifications'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { analyzeWorkspace, selectHomeKpis, type WorkspaceAnalysis } from '@aera/semantic-layer'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { AdminReadService } from './admin'
import {
  authRequestContext,
  bearer,
  HttpError,
  httpErrorFromAuth,
  jsonObject,
  stringField,
  type Env,
} from './http'
import { parseOverviewDashboardLayout } from './dashboard-layout'
import { parsePeriods, PeriodError } from './period'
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
import type { WorkspaceInvitationDelivery } from './team-delivery'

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
  auth: AuthService
  /** Billing is a separate authority from auth, trial and entitlements. */
  billing?: BillingFoundationService
  /** Centralized product-access resolver; frontend guards are display-only. */
  entitlements?: EntitlementService
  /** Payment lifecycle; production may deliberately use an unconfigured provider adapter. */
  payments?: PaymentService
  /** Durable user notification authority. */
  notifications?: NotificationService
  /** Trusted application result page. The client never supplies provider return URLs. */
  billingResultUrl?: string
  /** One-time plaintext invite tokens cross only this delivery boundary. */
  teamDelivery?: WorkspaceInvitationDelivery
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
  /** Shared only with the AERA website BFF; authenticates forwarded browser metadata. */
  webProxyKey?: Uint8Array
}

const CURRENCY = /^[A-Z]{3}$/
const WORKSPACE_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1_000

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value })
    return true
  } catch {
    return false
  }
}

function isLocale(value: string): boolean {
  try {
    new Intl.Locale(value)
    return true
  } catch {
    return false
  }
}

function userDto(user: AuthUser) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    firstName: user.firstName,
    lastName: user.lastName,
    locale: user.locale ?? 'ru-RU',
    timezone: user.timezone ?? 'Europe/Moscow',
    emailVerifiedAt: user.emailVerifiedAt,
    status: user.status,
    platformRole: user.platformRole ?? 'USER',
  } as const
}

function notificationDto(notification: Notification) {
  return {
    id: notification.id,
    workspaceId: notification.workspaceId,
    type: notification.type,
    severity: notification.severity,
    title: notification.title,
    body: notification.body,
    actionUrl: notification.actionUrl,
    createdAt: notification.createdAt,
    readAt: notification.readAt,
  } as const
}

function subscriptionDto(
  subscription: Awaited<ReturnType<BillingFoundationService['workspaceState']>>['subscription'],
): SubscriptionSnapshotDto | null {
  return subscription
    ? {
        id: subscription.id,
        status: subscription.status,
        planId: subscription.planId,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        trialStart: subscription.trialStart,
        trialEnd: subscription.trialEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      }
    : null
}

function sessionDto(user: AuthUser, session: IssuedSession): AuthSessionDto {
  return {
    sessionId: session.sessionId,
    accessToken: session.accessToken,
    accessExpiresAt: session.accessExpiresAt,
    refreshToken: session.refreshToken,
    refreshExpiresAt: session.refreshExpiresAt,
    user: userDto(user),
    emailVerificationRequired: user.emailVerifiedAt === null,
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
  const billing =
    options.billing ??
    new BillingFoundationService(canonicalMemoryBillingRepository(), {
      subscription: () => `sub_${randomUUID()}`,
      slot: () => `slot_${randomUUID()}`,
    })
  const fallbackEntitlementRepo = new MemoryEntitlementRepository()
  const entitlements = options.entitlements ?? new EntitlementService(fallbackEntitlementRepo)
  const payments =
    options.payments ??
    new PaymentService(
      billing,
      memoryPaymentRepository(),
      fallbackEntitlementRepo,
      unconfiguredPaymentProvider,
      {
        checkout: () => `checkout_${randomUUID()}`,
        payment: () => `payment_${randomUUID()}`,
        paymentAttempt: () => `payment_attempt_${randomUUID()}`,
        subscriptionChange: () => `subscription_change_${randomUUID()}`,
        webhook: () => `payment_webhook_${randomUUID()}`,
      },
    )
  const notifications =
    options.notifications ?? new NotificationService(new MemoryNotificationRepository())
  const authContext = (c: Context<Env>) =>
    authRequestContext(c, auth.hashIdentifier.bind(auth), options.webProxyKey, now)
  const store: TenantStore = options.runtime.store
  const admin = new AdminReadService(auth.store, store, billing, payments, entitlements, now)
  const loginLimiter = new RateLimiter(now, 10, 15 * 60_000)
  const verificationLimiter = new RateLimiter(now, 5, 15 * 60_000)
  const passwordResetLimiter = new RateLimiter(now, 5, 15 * 60_000)
  const passwordResetGlobalLimiter = new RateLimiter(now, 40, 5 * 60_000, 1)
  // Registration performs memory-hard password hashing. Bound both repeated-email abuse and
  // random-email CPU exhaustion; the global ceiling cannot be bypassed with spoofed headers.
  const registrationEmailLimiter = new RateLimiter(now, 5, 15 * 60_000)
  const registrationGlobalLimiter = new RateLimiter(now, 30, 5 * 60_000, 1)
  const trackingLimiter = new RateLimiter(now, 600, 60_000)
  const trackingSiteLimiter = new RateLimiter(now, 6_000, 60_000)
  const paymentCreationLimiter = new RateLimiter(now, 10, 60_000)
  // Platform operator sessions are privileged. Bound both cross-tenant reads and mutations
  // by authenticated operator id so a stolen session cannot become an unbounded scanner/action loop.
  const adminReadLimiter = new RateLimiter(now, 120, 60_000)
  const adminSearchLimiter = new RateLimiter(now, 30, 60_000)
  const adminMutationLimiter = new RateLimiter(now, 30, 60_000)
  const startedAt = now().getTime()
  const app = new Hono<Env>().basePath('/v1')

  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID())
    await next()
    c.header('x-request-id', c.get('requestId'))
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
      allowHeaders: [
        'authorization',
        'content-type',
        'idempotency-key',
        'x-aera-client',
        'x-aera-device-id',
      ],
      exposeHeaders: ['x-request-id'],
      maxAge: 600,
    })(c, next)
  })

  app.onError((err, c) => {
    const requestId = c.get('requestId') ?? 'unknown'
    const paymentHttp =
      err instanceof PaymentProviderUnconfiguredError
        ? new HttpError(503, err.code, 'errors.paymentProviderUnavailable')
        : err instanceof PaymentWebhookInvalidError
          ? new HttpError(401, err.code, 'errors.paymentWebhookInvalid')
          : err instanceof PaymentValidationError
            ? new HttpError(400, err.code, 'errors.validation')
            : err instanceof BillingCatalogError
              ? new HttpError(409, err.code, 'errors.billingUnavailable')
              : err instanceof PaymentConflictError
                ? new HttpError(
                    err.code === 'CHECKOUT_NOT_FOUND' ||
                      err.code === 'PAYMENT_NOT_FOUND' ||
                      err.code === 'WEBHOOK_NOT_FOUND'
                      ? 404
                      : 409,
                    err.code,
                    'errors.billingConflict',
                  )
                : err
    const entitlementHttp =
      paymentHttp instanceof ManualEntitlementReductionError
        ? new HttpError(409, 'ADMIN_ENTITLEMENT_REDUCTION_NOT_ALLOWED', 'errors.billingConflict')
        : paymentHttp
    const notificationHttp =
      entitlementHttp instanceof NotificationPreferenceError
        ? new HttpError(409, entitlementHttp.code, 'errors.validation')
        : entitlementHttp
    const translated =
      notificationHttp instanceof EntitlementDeniedError
        ? new HttpError(
            notificationHttp.code === 'LIMIT_EXCEEDED' ? 409 : 403,
            notificationHttp.code,
            notificationHttp.code === 'LIMIT_EXCEEDED'
              ? 'errors.entitlementExceeded'
              : 'errors.forbidden',
          )
        : notificationHttp
    const http = translated instanceof AuthError ? httpErrorFromAuth(translated) : translated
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

  const requireAccess = async (c: Context<Env>) => {
    const resolved = await auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', resolved.userId)
    return resolved
  }

  const requireUser = async (c: Context<Env>): Promise<string> => (await requireAccess(c)).userId

  const requireVerifiedUser = async (c: Context<Env>): Promise<string> => {
    const resolved = await requireAccess(c)
    if (!resolved.emailVerified) throw new AuthError('EMAIL_NOT_VERIFIED')
    return resolved.userId
  }

  const requirePlatformRole = async (
    c: Context<Env>,
    allowed: readonly PlatformRole[],
  ): Promise<AuthUser> => {
    const userId = await requireVerifiedUser(c)
    const user = await auth.store.getUser(userId)
    if (!user) throw new AuthError('UNAUTHENTICATED')
    const role = user.platformRole ?? 'USER'
    if (!allowed.includes(role))
      throw new HttpError(403, 'PLATFORM_PERMISSION_DENIED', 'errors.forbidden')
    return { ...user, platformRole: role }
  }

  const requireAdminRead = async (c: Context<Env>): Promise<AuthUser> => {
    const operator = await requirePlatformRole(c, ['ADMIN', 'SUPPORT'])
    if (!adminReadLimiter.allow(operator.id))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return operator
  }

  const requireAdminMutation = async (c: Context<Env>): Promise<AuthUser> => {
    const operator = await requirePlatformRole(c, ['ADMIN'])
    if (!adminMutationLimiter.allow(operator.id))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return operator
  }

  const adminReason = (body: Record<string, unknown>): string => {
    const reason = stringField(body, 'reason', { max: 500 })?.trim() ?? ''
    if (reason.length < 5)
      throw new HttpError(400, 'ADMIN_REASON_REQUIRED', 'errors.validation', {
        reason: 'TOO_SHORT',
      })
    return reason
  }

  const adminWorkspaceRepo = async (workspaceId: string): Promise<WorkspaceRepository> => {
    try {
      return await store.forWorkspace(workspaceId)
    } catch (error) {
      if (error instanceof WorkspaceNotFoundError)
        throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
      throw error
    }
  }

  const adminMutableWorkspace = async (
    workspaceId: string,
  ): Promise<{
    repo: WorkspaceRepository
    workspace: Awaited<ReturnType<WorkspaceRepository['getWorkspace']>>
  }> => {
    const repo = await adminWorkspaceRepo(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') === 'deleted')
      throw new HttpError(409, 'DELETED_WORKSPACE_IMMUTABLE', 'errors.billingConflict')
    return { repo, workspace }
  }

  const auditAdminActionRequested = (
    repo: WorkspaceRepository,
    operatorId: string,
    operation: string,
    targetType: string,
    targetId: string,
    reason: string,
    details: Record<string, string | number | boolean | null> = {},
  ): Promise<void> =>
    repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: operatorId,
      action: 'ADMIN_ACTION_REQUESTED',
      targetType,
      targetId,
      at: now().toISOString(),
      details: { operation, reason, ...details },
    })

  /** Membership + permission are resolved server-side; frontend guards are never security. */
  const access = async (
    c: Context<Env>,
    permission: WorkspacePermission,
  ): Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }> => {
    const userId = await requireVerifiedUser(c)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await store.listMemberships(userId)).find(
      (m) => m.workspaceId === workspaceId,
    )
    if (!membership || !workspaceId || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, role: membership.role }
  }

  const resolvedOnboarding = async (repo: WorkspaceRepository): Promise<OnboardingProgressDto> => {
    let progress = await repo.getOnboarding()
    if (!progress.initialSyncCompleted) {
      const businessConnections = new Map(
        (await repo.listConnections())
          .filter((connection) => connection.kind === 'business')
          .map((connection) => [connection.id, connection] as const),
      )
      const succeededInitial = (await repo.listSyncJobs())
        .filter(
          (job) =>
            job.kind === 'initial' &&
            job.state === 'succeeded' &&
            businessConnections.has(job.connectionId),
        )
        .sort(
          (a, b) =>
            (a.finishedAt ?? a.startedAt).localeCompare(b.finishedAt ?? b.startedAt) ||
            a.id.localeCompare(b.id),
        )[0]
      const connection = succeededInitial
        ? businessConnections.get(succeededInitial.connectionId)
        : undefined
      if (connection)
        progress = await repo.advanceOnboarding(
          { type: 'INITIAL_SYNC_SUCCEEDED', provider: connection.providerKey },
          now().toISOString(),
        )
    }
    return progress
  }

  const resolvedTrial = async (repo: WorkspaceRepository): Promise<TrialSnapshotDto> => {
    const at = now()
    const existing = await store.getTrialGrantForWorkspace(repo.workspaceId)
    if (existing) {
      const snapshot = trialSnapshot(existing, at)
      if (snapshot.status === 'EXPIRED' && existing.endedAt === null) {
        const ended = await store.markTrialEnded(repo.workspaceId, existing.endsAt)
        if (ended)
          await repo.appendAudit({
            id: randomUUID(),
            actorId: 'system',
            action: 'trial_expired',
            targetType: 'trial',
            targetId: existing.id,
            at: existing.endsAt,
            details: { endedAt: existing.endsAt },
          })
      }
      await billing.syncTrialSubscription({
        workspaceId: repo.workspaceId,
        trialStart: existing.startedAt,
        trialEnd: existing.endsAt,
        status: snapshot.status === 'EXPIRED' ? 'EXPIRED' : 'TRIALING',
        at,
      })
      return snapshot
    }

    const owner = (await store.listWorkspaceMemberships(repo.workspaceId)).find(
      (membership) => membership.role === 'owner' && membership.status === 'active',
    )
    if (!owner) return TRIAL_INELIGIBLE

    const usedByOwner = await store.getTrialGrantForUser(owner.userId)
    if (usedByOwner) return TRIAL_INELIGIBLE

    const businessConnections = new Map(
      (await repo.listConnections())
        .filter((connection) => connection.kind === 'business')
        .map((connection) => [connection.id, connection] as const),
    )
    const firstSuccessfulInitial = (await repo.listSyncJobs())
      .filter(
        (job) =>
          job.kind === 'initial' &&
          job.state === 'succeeded' &&
          businessConnections.has(job.connectionId),
      )
      .sort(
        (a, b) =>
          (a.finishedAt ?? a.startedAt).localeCompare(b.finishedAt ?? b.startedAt) ||
          a.id.localeCompare(b.id),
      )[0]
    if (!firstSuccessfulInitial) return TRIAL_NOT_STARTED

    const startedAt = firstSuccessfulInitial.finishedAt ?? firstSuccessfulInitial.startedAt
    const claim = await store.claimTrialGrant({
      id: `trial_${randomUUID()}`,
      userId: owner.userId,
      workspaceId: repo.workspaceId,
      startedAt,
      endsAt: trialEndsAt(startedAt),
      source: 'FIRST_INTEGRATION_ACTIVATED',
      createdAt: at.toISOString(),
    })

    if (claim.outcome === 'USER_ALREADY_USED') return TRIAL_INELIGIBLE
    if (claim.outcome === 'CREATED')
      await repo.appendAudit({
        id: randomUUID(),
        actorId: owner.userId,
        action: 'trial_started',
        targetType: 'trial',
        targetId: claim.grant.id,
        at: claim.grant.startedAt,
        details: {
          source: claim.grant.source,
          endsAt: claim.grant.endsAt,
        },
      })

    const snapshot = trialSnapshot(claim.grant, at)
    if (snapshot.status === 'EXPIRED' && claim.grant.endedAt === null) {
      const ended = await store.markTrialEnded(repo.workspaceId, claim.grant.endsAt)
      if (ended)
        await repo.appendAudit({
          id: randomUUID(),
          actorId: 'system',
          action: 'trial_expired',
          targetType: 'trial',
          targetId: claim.grant.id,
          at: claim.grant.endsAt,
          details: { endedAt: claim.grant.endsAt },
        })
    }
    await billing.syncTrialSubscription({
      workspaceId: repo.workspaceId,
      trialStart: claim.grant.startedAt,
      trialEnd: claim.grant.endsAt,
      status: snapshot.status === 'EXPIRED' ? 'EXPIRED' : 'TRIALING',
      at,
    })
    return snapshot
  }

  const resolvedEntitlements = async (
    repo: WorkspaceRepository,
    trial?: TrialSnapshotDto,
  ): Promise<EntitlementsDto> => {
    const workspace = await repo.getWorkspace()
    const trialSnapshotValue =
      trial ?? (workspace.isDemo ? TRIAL_NOT_STARTED : await resolvedTrial(repo))
    const subscription = workspace.isDemo
      ? null
      : (await billing.workspaceState(workspace.id)).subscription
    return entitlements.resolve({
      workspace,
      trialStatus: trialSnapshotValue.status,
      subscriptionStatus: subscription?.status ?? null,
      at: now(),
    })
  }

  const businessConnectionLimit = async (repo: WorkspaceRepository): Promise<number> =>
    limit((await resolvedEntitlements(repo)).values, 'crm.integrations.max')

  const integrationWriteAccess = async (repo: WorkspaceRepository): Promise<void> => {
    const onboarding = await resolvedOnboarding(repo)
    if (onboarding.currentStep !== 'READY') return
    const effective = await resolvedEntitlements(repo)
    requireWriteAccess(effective.accessMode)
  }

  const analysisFor = async (
    c: Context<Env>,
    repo: WorkspaceRepository,
  ): Promise<WorkspaceAnalysis> => {
    const at = now()
    const effective = await resolvedEntitlements(repo)
    if (effective.accessMode === 'BLOCKED')
      throw new HttpError(403, 'ACCESS_BLOCKED', 'errors.accessBlocked')
    requireEnabled(effective.values, 'analytics.dashboard')
    try {
      const periods = parsePeriods(c.req.query(), at, limit(effective.values, 'history.days'))
      return await analyzeWorkspace(repo, { ...periods, now: at })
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

  app.get('/admin/search', async (c) => {
    const operator = await requireAdminRead(c)
    if (!adminSearchLimiter.allow(operator.id))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const query = (c.req.query('q') ?? '').trim()
    if (query.length < 2 || query.length > 120 || !/[\p{L}\p{N}@]/u.test(query))
      throw new HttpError(400, 'INVALID_ADMIN_QUERY', 'errors.validation', {
        q: query.length < 2 ? 'TOO_SHORT' : query.length > 120 ? 'TOO_LONG' : 'MEANINGLESS',
      })
    return c.json<AdminSearchDto>(await admin.search(query))
  })

  app.get('/admin/users/:userId', async (c) => {
    await requireAdminRead(c)
    const detail = await admin.user(c.req.param('userId'))
    if (!detail) throw new HttpError(404, 'USER_NOT_FOUND', 'errors.notFound')
    return c.json<AdminUserDetailDto>(detail)
  })

  app.get('/admin/workspaces/:workspaceId', async (c) => {
    await requireAdminRead(c)
    const detail = await admin.workspace(c.req.param('workspaceId'))
    if (!detail) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return c.json<AdminWorkspaceDetailDto>(detail)
  })

  app.post('/admin/workspaces/:workspaceId/status', async (c) => {
    const operator = await requireAdminMutation(c)
    const body = (await jsonObject(c)) as AdminWorkspaceStatusChangeDto & Record<string, unknown>
    const reason = adminReason(body)
    const status = body['status']
    if (status !== 'active' && status !== 'suspended')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        status: 'INVALID',
      })
    const { repo, workspace: before } = await adminMutableWorkspace(c.req.param('workspaceId'))
    if (before.isDemo)
      throw new HttpError(409, 'DEMO_WORKSPACE_IMMUTABLE', 'errors.billingConflict')
    await auditAdminActionRequested(
      repo,
      operator.id,
      'workspace_status_change',
      'workspace',
      repo.workspaceId,
      reason,
      { requestedStatus: status, previousStatus: before.status ?? 'active' },
    )
    const updated = await store.setWorkspaceStatus(repo.workspaceId, status)
    if (!updated) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: operator.id,
      action: 'ADMIN_WORKSPACE_STATUS_CHANGED',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: now().toISOString(),
      details: { previousStatus: before.status ?? 'active', status, reason },
    })
    return c.json({ workspaceId: repo.workspaceId, status })
  })

  app.post('/admin/workspaces/:workspaceId/trial/extend', async (c) => {
    const operator = await requireAdminMutation(c)
    const body = (await jsonObject(c)) as AdminTrialExtensionDto & Record<string, unknown>
    const reason = adminReason(body)
    const endsAt = stringField(body, 'endsAt', { max: 64 })!
    const parsed = Date.parse(endsAt)
    if (!Number.isFinite(parsed) || parsed <= now().getTime())
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        endsAt: 'INVALID',
      })
    const { repo } = await adminMutableWorkspace(c.req.param('workspaceId'))
    const subscriptionState = await billing.workspaceState(repo.workspaceId)
    if (subscriptionState.subscription !== null && subscriptionState.subscription.planId !== null)
      throw new HttpError(409, 'TRIAL_EXTENSION_NOT_ALLOWED', 'errors.billingConflict')
    await auditAdminActionRequested(
      repo,
      operator.id,
      'trial_extend',
      'trial',
      repo.workspaceId,
      reason,
      { requestedEndsAt: new Date(parsed).toISOString() },
    )
    const extended = await store.extendTrial(repo.workspaceId, new Date(parsed).toISOString())
    if (!extended) throw new HttpError(409, 'TRIAL_EXTENSION_NOT_ALLOWED', 'errors.billingConflict')
    await billing.syncTrialSubscription({
      workspaceId: repo.workspaceId,
      trialStart: extended.startedAt,
      trialEnd: extended.endsAt,
      status: 'TRIALING',
      at: now(),
    })
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: operator.id,
      action: 'ADMIN_TRIAL_EXTENDED',
      targetType: 'trial',
      targetId: extended.id,
      at: now().toISOString(),
      details: { endsAt: extended.endsAt, reason },
    })
    return c.json({ workspaceId: repo.workspaceId, trial: trialSnapshot(extended, now()) })
  })

  app.post('/admin/workspaces/:workspaceId/entitlements/temporary', async (c) => {
    const operator = await requireAdminMutation(c)
    const body = (await jsonObject(c)) as AdminTemporaryEntitlementDto & Record<string, unknown>
    const reason = adminReason(body)
    const key = body['key']
    const value = body['value']
    const endsAtRaw = body['endsAt']
    const validKey =
      typeof key === 'string' &&
      ([...BOOLEAN_ENTITLEMENT_KEYS, ...NUMBER_ENTITLEMENT_KEYS] as readonly string[]).includes(key)
    const booleanKey =
      typeof key === 'string' && (BOOLEAN_ENTITLEMENT_KEYS as readonly string[]).includes(key)
    const numberKey =
      typeof key === 'string' && (NUMBER_ENTITLEMENT_KEYS as readonly string[]).includes(key)
    const endsAt = typeof endsAtRaw === 'string' ? new Date(endsAtRaw) : null
    if (
      !validKey ||
      (booleanKey && typeof value !== 'boolean') ||
      (numberKey &&
        (typeof value !== 'number' ||
          !Number.isFinite(value) ||
          !Number.isInteger(value) ||
          value < 0)) ||
      !endsAt ||
      !Number.isFinite(endsAt.getTime()) ||
      endsAt.getTime() <= now().getTime()
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')

    const { repo, workspace } = await adminMutableWorkspace(c.req.param('workspaceId'))
    const at = now()
    const currentValues = await entitlements.resolveValues(workspace, at)
    const currentValue = (currentValues as Record<string, boolean | number>)[key as string]
    if (
      (booleanKey && value !== true) ||
      (numberKey &&
        typeof value === 'number' &&
        typeof currentValue === 'number' &&
        value < currentValue)
    )
      throw new HttpError(409, 'ADMIN_ENTITLEMENT_REDUCTION_NOT_ALLOWED', 'errors.billingConflict')
    await auditAdminActionRequested(
      repo,
      operator.id,
      'temporary_entitlement_grant',
      'workspace',
      repo.workspaceId,
      reason,
      {
        key: key as string,
        value: value as boolean | number,
        requestedEndsAt: endsAt.toISOString(),
      },
    )
    const grant = await entitlements.grantManual({
      id: `grant_admin_${randomUUID()}`,
      workspaceId: repo.workspaceId,
      key: key as EntitlementKey,
      value: value as boolean | number,
      sourceId: `admin:${operator.id}:${randomUUID()}`,
      startsAt: at.toISOString(),
      endsAt: endsAt.toISOString(),
      createdAt: at.toISOString(),
    })
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: operator.id,
      action: 'ADMIN_ENTITLEMENT_GRANTED',
      targetType: 'entitlement_grant',
      targetId: grant.id,
      at: at.toISOString(),
      details: {
        key: grant.key,
        value: typeof grant.value === 'boolean' ? grant.value : grant.value,
        endsAt: grant.endsAt,
        reason,
      },
    })
    return c.json(
      { grant, values: await entitlements.resolveValues(await repo.getWorkspace(), at) },
      201,
    )
  })

  app.post('/admin/workspaces/:workspaceId/entitlements/refresh', async (c) => {
    const operator = await requireAdminMutation(c)
    const body = (await jsonObject(c)) as AdminEntitlementRefreshDto & Record<string, unknown>
    const reason = adminReason(body)
    const { repo } = await adminMutableWorkspace(c.req.param('workspaceId'))
    await auditAdminActionRequested(
      repo,
      operator.id,
      'entitlements_refresh',
      'workspace',
      repo.workspaceId,
      reason,
    )
    const effective = await resolvedEntitlements(repo)
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: operator.id,
      action: 'ADMIN_ENTITLEMENTS_REFRESHED',
      targetType: 'workspace',
      targetId: repo.workspaceId,
      at: now().toISOString(),
      details: { reason },
    })
    return c.json<EntitlementsDto>(effective)
  })

  app.post('/admin/workspaces/:workspaceId/integrations/:connectionId/retry-sync', async (c) => {
    const operator = await requireAdminMutation(c)
    const body = (await jsonObject(c)) as AdminSyncRetryDto & Record<string, unknown>
    const reason = adminReason(body)
    const { repo, workspace } = await adminMutableWorkspace(c.req.param('workspaceId'))
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(409, 'WORKSPACE_NOT_ACTIVE', 'errors.billingConflict')
    const connection = await repo.getConnection(c.req.param('connectionId'))
    if (!connection || connection.health.status === 'disconnected')
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    if (!connection.capabilities.polling && !connection.capabilities.incrementalSync)
      throw new HttpError(400, 'SYNC_NOT_SUPPORTED', 'errors.syncNotSupported')
    await auditAdminActionRequested(
      repo,
      operator.id,
      'sync_retry',
      'connection',
      connection.id,
      reason,
    )
    const at = now().toISOString()
    const { job, created } = await enqueueSyncJob(repo, {
      id: `admin_sync_${randomUUID()}`,
      connectionId: connection.id,
      kind: 'incremental',
      at,
    })
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: operator.id,
      action: 'ADMIN_SYNC_RETRIED',
      targetType: 'connection',
      targetId: connection.id,
      at,
      details: { jobId: job.id, coalesced: !created, reason },
    })
    if (created) options.onSyncEnqueued?.(repo.workspaceId)
    return c.json({ jobId: job.id, state: job.state, coalesced: !created }, 202)
  })

  app.post('/admin/workspaces/:workspaceId/webhooks/:eventId/retry', async (c) => {
    const operator = await requireAdminMutation(c)
    const body = (await jsonObject(c)) as AdminWebhookRetryDto & Record<string, unknown>
    const reason = adminReason(body)
    const { repo } = await adminMutableWorkspace(c.req.param('workspaceId'))
    const at = now()
    await auditAdminActionRequested(
      repo,
      operator.id,
      'payment_webhook_retry',
      'payment_webhook_event',
      c.req.param('eventId'),
      reason,
    )
    try {
      const result = await payments.retryWebhook(repo.workspaceId, c.req.param('eventId'), at)
      await repo.appendAudit({
        id: `aud_${randomUUID()}`,
        actorId: operator.id,
        action: 'ADMIN_WEBHOOK_RETRIED',
        targetType: 'payment_webhook_event',
        targetId: c.req.param('eventId'),
        at: at.toISOString(),
        details: { reason, outcome: 'processed', attempts: result.attempts },
      })
      return c.json(result)
    } catch (error) {
      await repo.appendAudit({
        id: `aud_${randomUUID()}`,
        actorId: operator.id,
        action: 'ADMIN_WEBHOOK_RETRIED',
        targetType: 'payment_webhook_event',
        targetId: c.req.param('eventId'),
        at: at.toISOString(),
        details: {
          reason,
          outcome: 'failed',
          errorCode: error instanceof PaymentConflictError ? error.code : 'RETRY_FAILED',
        },
      })
      throw error
    }
  })

  app.post('/admin/workspaces/:workspaceId/integrations/:connectionId/disable', async (c) => {
    const operator = await requireAdminMutation(c)
    const body = (await jsonObject(c)) as AdminIntegrationDisableDto & Record<string, unknown>
    const reason = adminReason(body)
    const { repo } = await adminMutableWorkspace(c.req.param('workspaceId'))
    const connection = await repo.getConnection(c.req.param('connectionId'))
    if (!connection || connection.health.status === 'disconnected')
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    await auditAdminActionRequested(
      repo,
      operator.id,
      'integration_disable',
      'connection',
      connection.id,
      reason,
    )
    await options.runtime.removeConnection(repo, connection.id, operator.id)
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: operator.id,
      action: 'ADMIN_INTEGRATION_DISABLED',
      targetType: 'connection',
      targetId: connection.id,
      at: now().toISOString(),
      details: { reason },
    })
    return c.body(null, 204)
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

  app.get('/pricing', async (c) => {
    const at = now()
    const [plans, addons] = await Promise.all([
      billing.catalog(at, 'MONTH'),
      billing.crmAddonCatalog(at, 'MONTH'),
    ])
    return c.json<PricingCatalogDto>({
      plans: plans.map(({ plan, price }) => ({
        id: plan.id,
        code: plan.code,
        name: plan.name,
        prices: [
          {
            id: price.id,
            currency: price.currency,
            amountMinor: price.amountMinor,
            billingPeriod: price.billingPeriod,
            activeFrom: price.activeFrom,
          },
        ],
      })),
      crmAddons: addons.map((price) => ({
        id: price.id,
        code: price.code,
        extraSlots: price.extraSlots as 1 | 3 | 5 | 9,
        prices: [
          {
            id: price.id,
            currency: price.currency,
            amountMinor: price.amountMinor,
            billingPeriod: price.billingPeriod,
            activeFrom: price.activeFrom,
          },
        ],
      })),
    })
  })

  app.post('/workspaces/:workspaceId/billing/checkout', async (c) => {
    await access(c, 'billing.manage')
    const paymentRateKey = `${c.get('userId')}:${c.req.param('workspaceId')}`
    if (!paymentCreationLimiter.allow(paymentRateKey))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    if (!options.billingResultUrl)
      throw new HttpError(
        503,
        'PAYMENT_RETURN_URL_UNCONFIGURED',
        'errors.paymentProviderUnavailable',
      )

    const idempotencyKey = c.req.header('idempotency-key')?.trim()
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new PaymentValidationError('IDEMPOTENCY_KEY_REQUIRED')

    const body = (await jsonObject(c)) as BillingCheckoutCreateDto & Record<string, unknown>
    const planCode = body['planCode']
    const billingPeriod = body['billingPeriod']
    const addons =
      body['addons'] && typeof body['addons'] === 'object' && !Array.isArray(body['addons'])
        ? (body['addons'] as Record<string, unknown>)
        : null
    const crmSlots = addons?.['crmSlots']

    if (
      typeof planCode !== 'string' ||
      !(PLAN_CODES as readonly string[]).includes(planCode) ||
      typeof billingPeriod !== 'string' ||
      !(BILLING_PERIODS as readonly string[]).includes(billingPeriod) ||
      typeof crmSlots !== 'number' ||
      !(CRM_EXTRA_SLOT_OPTIONS as readonly number[]).includes(crmSlots)
    )
      throw new PaymentValidationError('INVALID_CHECKOUT_SELECTION')

    const resultBase = options.billingResultUrl
    const separator = resultBase.includes('?') ? '&' : '?'
    const checkout = await payments.createCheckout({
      workspaceId: c.req.param('workspaceId'),
      selection: {
        planCode: planCode as BillingCheckoutCreateDto['planCode'],
        billingPeriod: billingPeriod as BillingCheckoutCreateDto['billingPeriod'],
        extraCrmSlots: crmSlots as BillingCheckoutCreateDto['addons']['crmSlots'],
      },
      idempotencyKey,
      successUrl: `${resultBase}${separator}providerReturn=success`,
      cancelUrl: `${resultBase}${separator}providerReturn=cancel`,
      at: now(),
    })
    return c.json<BillingCheckoutDto>(checkout, 201)
  })

  app.get('/workspaces/:workspaceId/billing/checkout/:checkoutId/status', async (c) => {
    await access(c, 'billing.manage')
    return c.json<BillingCheckoutDto>(
      await payments.checkoutStatus(c.req.param('workspaceId'), c.req.param('checkoutId')),
    )
  })

  app.get('/workspaces/:workspaceId/billing', async (c) => {
    const { repo } = await access(c, 'billing.manage')
    const workspaceId = c.req.param('workspaceId')
    const [state, configuration, connections, pendingChange] = await Promise.all([
      billing.workspaceState(workspaceId),
      billing.paidConfiguration(workspaceId),
      repo.listConnections(),
      payments.pendingSubscriptionChange(workspaceId),
    ])
    const pendingPlan = pendingChange ? await billing.planById(pendingChange.targetPlanId) : null
    const businessUsed = connections.filter(
      (connection) => connection.kind === 'business' && connection.health.status !== 'disconnected',
    ).length

    return c.json<BillingSummaryDto>({
      providerConfigured: payments.providerConfigured,
      subscription: subscriptionDto(state.subscription),
      currentPlan: configuration
        ? {
            id: configuration.plan.id,
            code: configuration.plan.code,
            name: configuration.plan.name,
          }
        : null,
      currentPrice: configuration
        ? {
            id: configuration.planPrice.id,
            currency: configuration.planPrice.currency,
            amountMinor: configuration.planPrice.amountMinor,
            billingPeriod: configuration.planPrice.billingPeriod,
            activeFrom: configuration.planPrice.activeFrom,
          }
        : null,
      amountMinor: configuration?.amountMinor ?? null,
      currency: 'RUB',
      nextChargeAt:
        state.subscription?.status === 'ACTIVE' && !state.subscription.cancelAtPeriodEnd
          ? state.subscription.currentPeriodEnd
          : null,
      crm: {
        included: configuration ? 1 : 0,
        purchasedTotal: configuration?.crmItem.quantity ?? 0,
        extraPurchased: configuration ? Math.max(0, configuration.crmItem.quantity - 1) : 0,
        used: businessUsed,
      },
      paymentMethod: null,
      pendingChange: pendingChange
        ? {
            ...pendingChange,
            targetPlan: pendingPlan
              ? {
                  id: pendingPlan.id,
                  code: pendingPlan.code,
                  name: pendingPlan.name,
                }
              : null,
          }
        : null,
    })
  })

  app.get('/workspaces/:workspaceId/billing/payments', async (c) => {
    await access(c, 'billing.manage')
    const rows = await payments.paymentHistory(c.req.param('workspaceId'))
    return c.json<BillingPaymentsDto>({
      payments: rows.map((payment) => ({
        id: payment.id,
        providerPaymentId: payment.providerPaymentId,
        providerInvoiceId: payment.providerInvoiceId,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        status: payment.status,
        refundedAmountMinor: payment.refundedAmountMinor,
        documentUrl: payment.documentUrl,
        createdAt: payment.createdAt,
        paidAt: payment.paidAt,
        failedAt: payment.failedAt,
      })),
    })
  })

  app.post('/workspaces/:workspaceId/billing/subscription/change-plan', async (c) => {
    const { repo } = await access(c, 'billing.manage')
    const rateKey = `${c.get('userId')}:${c.req.param('workspaceId')}:change`
    if (!paymentCreationLimiter.allow(rateKey))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')

    const idempotencyKey = c.req.header('idempotency-key')?.trim()
    if (!idempotencyKey || idempotencyKey.length > 200)
      throw new PaymentValidationError('IDEMPOTENCY_KEY_REQUIRED')

    const body = (await jsonObject(c)) as BillingChangePlanDto & Record<string, unknown>
    const planCode = body['planCode']
    const billingPeriod = body['billingPeriod']
    const addons =
      body['addons'] && typeof body['addons'] === 'object' && !Array.isArray(body['addons'])
        ? (body['addons'] as Record<string, unknown>)
        : null
    const crmSlots = addons?.['crmSlots']
    const rawKeep = body['keepIntegrationIds']
    const keepIntegrationIds =
      Array.isArray(rawKeep) && rawKeep.every((value) => typeof value === 'string') ? rawKeep : null

    if (
      typeof planCode !== 'string' ||
      !(PLAN_CODES as readonly string[]).includes(planCode) ||
      typeof billingPeriod !== 'string' ||
      !(BILLING_PERIODS as readonly string[]).includes(billingPeriod) ||
      typeof crmSlots !== 'number' ||
      !(CRM_EXTRA_SLOT_OPTIONS as readonly number[]).includes(crmSlots) ||
      keepIntegrationIds === null
    )
      throw new PaymentValidationError('INVALID_CHECKOUT_SELECTION')

    const activeBusinessIntegrationIds = (await repo.listConnections())
      .filter(
        (connection) =>
          connection.kind === 'business' && connection.health.status !== 'disconnected',
      )
      .map((connection) => connection.id)

    const result = await payments.requestSubscriptionChange({
      workspaceId: c.req.param('workspaceId'),
      selection: {
        planCode: planCode as BillingChangePlanDto['planCode'],
        billingPeriod: billingPeriod as BillingChangePlanDto['billingPeriod'],
        extraCrmSlots: crmSlots as BillingChangePlanDto['addons']['crmSlots'],
      },
      idempotencyKey,
      activeBusinessIntegrationIds,
      keepIntegrationIds,
      at: now(),
    })
    return c.json<BillingSubscriptionChangeDto>(result, 202)
  })

  app.post('/workspaces/:workspaceId/billing/subscription/cancel', async (c) => {
    await access(c, 'billing.manage')
    return c.json<SubscriptionSnapshotDto>(
      subscriptionDto(await payments.scheduleCancellation(c.req.param('workspaceId'), now()))!,
    )
  })

  app.post('/workspaces/:workspaceId/billing/subscription/resume', async (c) => {
    await access(c, 'billing.manage')
    return c.json<SubscriptionSnapshotDto>(
      subscriptionDto(await payments.resumeSubscription(c.req.param('workspaceId'), now()))!,
    )
  })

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
    const { user, session, verificationDelivery } = await auth.register(
      {
        email,
        password: stringField(body, 'password', { max: 256 })!,
        firstName: stringField(body, 'firstName', { max: 120, optional: true }),
        lastName: stringField(body, 'lastName', { max: 120, optional: true }),
        displayName: stringField(body, 'displayName', { max: 120, optional: true }),
      },
      authContext(c),
    )
    return c.json<RegistrationResultDto>(
      { ...sessionDto(user, session), verificationDelivery },
      201,
    )
  })

  app.post('/auth/login', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const password = stringField(body, 'password', { max: 256 })!
    if (!loginLimiter.allow(`email:${email.trim().toLowerCase()}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const { user, session } = await auth.login({ email, password }, authContext(c))
    return c.json<AuthSessionDto>(sessionDto(user, session))
  })

  app.post('/auth/verify-email', async (c) => {
    const body = await jsonObject(c)
    const user = await auth.verifyEmail(stringField(body, 'token', { max: 512 })!, authContext(c))
    return c.json<VerifyEmailResultDto>({ verified: true, user: userDto(user) })
  })

  app.post('/auth/verify-email/resend', async (c) => {
    const userId = await requireUser(c)
    if (!verificationLimiter.allow(`user:${userId}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    await auth.resendEmailVerification(userId, authContext(c))
    return c.json<AuthAcceptedDto>({ accepted: true }, 202)
  })

  app.post('/auth/password-reset/request', async (c) => {
    const body = await jsonObject(c)
    const email = stringField(body, 'email', { max: 254 })!
    const key = normalizeEmail(email)
    if (!passwordResetGlobalLimiter.allow('all') || !passwordResetLimiter.allow(key))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    await auth.requestPasswordReset(email, authContext(c))
    return c.json<AuthAcceptedDto>({ accepted: true }, 202)
  })

  app.post('/auth/password-reset/confirm', async (c) => {
    const body = await jsonObject(c)
    await auth.confirmPasswordReset(
      stringField(body, 'token', { max: 512 })!,
      stringField(body, 'password', { max: 256 })!,
      authContext(c),
    )
    return c.body(null, 204)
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
      sessionDto(user, await auth.issueSession(user.id, authContext(c))),
    )
  })

  app.post('/auth/logout', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { refreshToken?: unknown }
    const accessToken = bearer(c.req.header('authorization'))
    await auth.logout(
      {
        ...(accessToken ? { accessToken } : {}),
        ...(typeof body.refreshToken === 'string' ? { refreshToken: body.refreshToken } : {}),
      },
      authContext(c),
    )
    return c.body(null, 204)
  })

  app.get('/auth/sessions', async (c) => {
    const resolved = await requireAccess(c)
    const sessions = await auth.listSessions(resolved.userId)
    return c.json<AuthSessionsDto>({
      sessions: sessions.map((session) => ({
        ...session,
        current: session.id === resolved.sessionId,
      })),
    })
  })

  app.delete('/auth/sessions/:sessionId', async (c) => {
    const resolved = await requireAccess(c)
    await auth.revokeSession(resolved.userId, c.req.param('sessionId'), authContext(c))
    return c.body(null, 204)
  })

  app.post('/auth/sessions/revoke-others', async (c) => {
    const resolved = await requireAccess(c)
    await auth.revokeOtherSessions(resolved.userId, resolved.sessionId, authContext(c))
    return c.body(null, 204)
  })

  app.get('/bootstrap', async (c) => {
    const resolved = await requireAccess(c)
    const user = await auth.store.getUser(resolved.userId)
    if (!user) throw new AuthError('UNAUTHENTICATED')

    if (!resolved.emailVerified) {
      return c.json<BootstrapDto>({
        user: userDto(user),
        state: 'REGISTERED_UNVERIFIED',
        organizations: [],
        organization: null,
        membership: null,
        entitlements: null,
        subscription: null,
        trial: null,
        onboarding: null,
        notifications: null,
      })
    }

    const memberships = (await store.listMemberships(resolved.userId))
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
          const values = await entitlements.resolveValues(workspace, now())
          return {
            membership,
            workspace,
            maxBusinessSources: limit(values, 'crm.integrations.max'),
          }
        }),
      )
    ).filter(({ workspace }) => (workspace.status ?? 'active') === 'active')
    const organizations = candidates.map(({ membership, workspace, maxBusinessSources }) =>
      workspaceSummary(workspace, membership.role, maxBusinessSources),
    )

    const requested = c.req.query('workspaceId')
    const selected = requested
      ? candidates.find(({ membership }) => membership.workspaceId === requested)
      : candidates[0]
    if (requested && !selected)
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')

    if (!selected) {
      return c.json<BootstrapDto>({
        user: userDto(user),
        state: 'WORKSPACE_REQUIRED',
        organizations,
        organization: null,
        membership: null,
        entitlements: null,
        subscription: null,
        trial: null,
        onboarding: null,
        notifications: null,
      })
    }

    const { membership: selectedMembership, workspace } = selected
    const selectedRepo = await store.forWorkspace(workspace.id)
    const selectedTrial = workspace.isDemo ? null : await resolvedTrial(selectedRepo)
    const selectedSubscription = workspace.isDemo
      ? null
      : subscriptionDto((await billing.workspaceState(workspace.id)).subscription)
    const selectedEntitlements = await resolvedEntitlements(
      selectedRepo,
      selectedTrial ?? TRIAL_NOT_STARTED,
    )
    return c.json<BootstrapDto>({
      user: userDto(user),
      state: 'WORKSPACE_READY',
      organizations,
      organization: workspaceSummary(
        workspace,
        selectedMembership.role,
        limit(selectedEntitlements.values, 'crm.integrations.max'),
      ),
      membership: {
        id: selectedMembership.id,
        workspaceId: selectedMembership.workspaceId,
        userId: selectedMembership.userId,
        role: selectedMembership.role,
        status: selectedMembership.status,
        invitedAt: selectedMembership.invitedAt,
        joinedAt: selectedMembership.joinedAt,
        permissions: [...workspacePermissionsForRole(selectedMembership.role)],
      },
      entitlements: selectedEntitlements,
      subscription: selectedSubscription,
      trial: selectedTrial,
      onboarding: await resolvedOnboarding(selectedRepo),
      notifications: { unreadCount: await notifications.unreadCount(resolved.userId) },
    })
  })

  app.get('/workspaces/:workspaceId/trial', async (c) => {
    const { repo } = await access(c, 'workspace.read')
    const workspace = await repo.getWorkspace()
    return c.json<TrialSnapshotDto>(
      workspace.isDemo ? TRIAL_NOT_STARTED : await resolvedTrial(repo),
    )
  })

  app.get('/workspaces/:workspaceId/onboarding', async (c) => {
    const { repo } = await access(c, 'workspace.read')
    return c.json<OnboardingProgressDto>(await resolvedOnboarding(repo))
  })

  app.post('/workspaces/:workspaceId/onboarding/provider', async (c) => {
    const { repo } = await access(c, 'integrations.manage')
    const body = await jsonObject(c)
    const provider = stringField(body, 'provider', { max: 80 })!.trim()
    if (!provider)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        provider: 'REQUIRED',
      })
    return c.json<OnboardingProgressDto>(
      await repo.advanceOnboarding({ type: 'PROVIDER_SELECTED', provider }, now().toISOString()),
    )
  })

  app.post('/auth/email-change/confirm', async (c) => {
    const body = (await jsonObject(c)) as EmailChangeConfirmDto & Record<string, unknown>
    const user = await auth.confirmEmailChange(
      stringField(body, 'token', { max: 512 })!,
      authContext(c),
    )
    return c.json<UserDto>(userDto(user))
  })

  app.get('/notifications', async (c) => {
    const userId = await requireUser(c)
    const unreadRaw = c.req.query('unreadOnly')
    const unreadOnly =
      unreadRaw === undefined || unreadRaw === 'false'
        ? false
        : unreadRaw === 'true'
          ? true
          : null
    const limitRaw = c.req.query('limit')
    const requestedLimit = limitRaw === undefined ? 50 : Number(limitRaw)
    if (
      unreadOnly === null ||
      !Number.isInteger(requestedLimit) ||
      requestedLimit < 1 ||
      requestedLimit > 100
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')

    const [items, unreadCount] = await Promise.all([
      notifications.listForUser(userId, { unreadOnly, limit: requestedLimit }),
      notifications.unreadCount(userId),
    ])
    return c.json<NotificationListDto>({
      items: items.map(notificationDto),
      unreadCount,
    })
  })

  app.post('/notifications/:notificationId/read', async (c) => {
    const userId = await requireUser(c)
    const marked = await notifications.markRead(
      userId,
      c.req.param('notificationId'),
      now().toISOString(),
    )
    if (!marked) throw new HttpError(404, 'NOTIFICATION_NOT_FOUND', 'errors.notFound')
    return c.body(null, 204)
  })

  app.post('/notifications/read-all', async (c) => {
    const userId = await requireUser(c)
    await notifications.markAllRead(userId, now().toISOString())
    return c.body(null, 204)
  })

  app.get('/notifications/preferences', async (c) => {
    const userId = await requireUser(c)
    const saved = new Map(
      (await notifications.listPreferences(userId)).map((preference) => [
        preference.type,
        preference,
      ]),
    )
    return c.json<NotificationPreferencesDto>({
      items: NOTIFICATION_TYPES.map((type) => {
        const preference = saved.get(type)
        return {
          type,
          emailEnabled: notificationIsMandatory(type)
            ? true
            : (preference?.emailEnabled ?? true),
          inAppEnabled: notificationIsMandatory(type)
            ? true
            : (preference?.inAppEnabled ?? true),
          mandatory: notificationIsMandatory(type),
        }
      }),
    })
  })

  app.patch('/notifications/preferences/:type', async (c) => {
    const userId = await requireUser(c)
    const type = c.req.param('type') as NotificationType
    if (!(NOTIFICATION_TYPES as readonly string[]).includes(type))
      throw new HttpError(404, 'NOTIFICATION_TYPE_NOT_FOUND', 'errors.notFound')
    const body = (await jsonObject(c)) as UpdateNotificationPreferenceDto &
      Record<string, unknown>
    const emailEnabled = body['emailEnabled']
    const inAppEnabled = body['inAppEnabled']
    if (typeof emailEnabled !== 'boolean' || typeof inAppEnabled !== 'boolean')
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const preference = await notifications.setPreference(
      userId,
      type,
      { emailEnabled, inAppEnabled },
      now().toISOString(),
    )
    return c.json({
      type,
      emailEnabled: preference.emailEnabled,
      inAppEnabled: preference.inAppEnabled,
      mandatory: notificationIsMandatory(type),
    })
  })

  app.get('/me', async (c) => {
    const resolved = await requireAccess(c)
    const memberships = resolved.emailVerified
      ? (await store.listMemberships(resolved.userId)).filter(
          (membership) => membership.status === 'active',
        )
      : []
    const workspaces = (
      await Promise.all(
        memberships.map(async (membership) => {
          const workspace = await (await store.forWorkspace(membership.workspaceId)).getWorkspace()
          const values = await entitlements.resolveValues(workspace, now())
          return {
            membership,
            workspace,
            maxBusinessSources: limit(values, 'crm.integrations.max'),
          }
        }),
      )
    )
      .filter(({ workspace }) => (workspace.status ?? 'active') === 'active')
      .map(({ membership, workspace, maxBusinessSources }) =>
        workspaceSummary(workspace, membership.role, maxBusinessSources),
      )
    const user = await auth.store.getUser(resolved.userId)
    return c.json<MeDto>({
      user: user
        ? userDto(user)
        : {
            id: resolved.userId,
            email: null,
            displayName: resolved.userId,
            firstName: resolved.userId,
            lastName: null,
            locale: 'ru-RU',
            timezone: 'Europe/Moscow',
            emailVerifiedAt: null,
            status: 'ACTIVE',
            platformRole: 'USER',
          },
      workspaces,
    })
  })

  app.get('/me/entitlements', async (c) => {
    const userId = await requireVerifiedUser(c)
    const memberships = (await store.listMemberships(userId))
      .filter((membership) => membership.status === 'active')
      .sort(
        (a, b) =>
          (a.joinedAt ?? a.createdAt).localeCompare(b.joinedAt ?? b.createdAt) ||
          a.workspaceId.localeCompare(b.workspaceId),
      )
    const requested = c.req.query('workspaceId')
    const membership = requested
      ? memberships.find((candidate) => candidate.workspaceId === requested)
      : memberships[0]
    if (!membership) throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const repo = await store.forWorkspace(membership.workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return c.json<EntitlementsDto>(await resolvedEntitlements(repo))
  })

  app.patch('/me/profile', async (c) => {
    const userId = await requireUser(c)
    const body = (await jsonObject(c)) as UpdateProfileDto & Record<string, unknown>
    const patch: UpdateProfileDto = {}
    const fields: Record<string, string> = {}

    if (body['firstName'] !== undefined) {
      const firstName = stringField(body, 'firstName', { max: 120 })!.trim()
      if (!firstName) fields['firstName'] = 'REQUIRED'
      else patch.firstName = firstName
    }
    if (body['lastName'] !== undefined) {
      if (body['lastName'] === null) patch.lastName = null
      else {
        const lastName = stringField(body, 'lastName', { max: 120 })!.trim()
        patch.lastName = lastName || null
      }
    }
    if (body['locale'] !== undefined) {
      const locale = stringField(body, 'locale', { max: 35 })!.trim()
      if (!isLocale(locale)) fields['locale'] = 'INVALID'
      else patch.locale = locale
    }
    if (body['timezone'] !== undefined) {
      const timezone = stringField(body, 'timezone', { max: 64 })!.trim()
      if (!isTimeZone(timezone)) fields['timezone'] = 'INVALID'
      else patch.timezone = timezone
    }
    if (Object.keys(fields).length > 0)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)

    return c.json<UserDto>(userDto(await auth.updateProfile(userId, patch, authContext(c))))
  })

  app.post('/me/email-change', async (c) => {
    const userId = await requireVerifiedUser(c)
    if (!verificationLimiter.allow(`email-change:${userId}`))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = (await jsonObject(c)) as EmailChangeRequestDto & Record<string, unknown>
    await auth.requestEmailChange(userId, stringField(body, 'email', { max: 254 })!, authContext(c))
    return c.json<AuthAcceptedDto>({ accepted: true }, 202)
  })

  app.post('/me/password/change', async (c) => {
    const resolved = await requireAccess(c)
    const body = (await jsonObject(c)) as PasswordChangeDto & Record<string, unknown>
    await auth.changePassword(
      resolved.userId,
      resolved.sessionId,
      stringField(body, 'currentPassword', { max: 256 })!,
      stringField(body, 'newPassword', { max: 256 })!,
      authContext(c),
    )
    return c.body(null, 204)
  })

  app.delete('/me', async (c) => {
    const userId = await requireUser(c)
    await auth.disableUser(userId)
    return c.body(null, 204)
  })

  app.post('/workspaces', async (c) => {
    const userId = await requireVerifiedUser(c)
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
    const workspaceValues = await entitlements.resolveValues(workspace, now())
    return c.json<WorkspaceSummaryDto>(
      workspaceSummary(workspace, 'owner', limit(workspaceValues, 'crm.integrations.max')),
      201,
    )
  })

  app.patch('/workspaces/:workspaceId', async (c) => {
    const { repo, role } = await access(c, 'workspace.update')
    const body = await jsonObject(c)
    const current = await repo.getWorkspace()
    const name = stringField(body, 'name', { max: 120, optional: true })?.trim()
    const baseCurrency = stringField(body, 'baseCurrency', { max: 16, optional: true })
      ?.trim()
      .toUpperCase()
    const timezone = stringField(body, 'timezone', { max: 64, optional: true })?.trim()
    const locale = stringField(body, 'locale', { max: 35, optional: true })?.trim()
    const expected = body['expectedBusinessSources']
    const fields: Record<string, string> = {}
    if (name !== undefined && name.length === 0) fields['name'] = 'REQUIRED'
    if (baseCurrency !== undefined && !CURRENCY.test(baseCurrency))
      fields['baseCurrency'] = 'INVALID'
    if (timezone !== undefined && !isTimeZone(timezone)) fields['timezone'] = 'INVALID'
    if (locale !== undefined && !isLocale(locale)) fields['locale'] = 'INVALID'
    if (Object.keys(fields).length > 0)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', fields)
    if (expected !== undefined) {
      const effective = await resolvedEntitlements(repo)
      const maxBusinessConnections = limit(effective.values, 'crm.integrations.max')
      if (
        typeof expected !== 'number' ||
        !Number.isInteger(expected) ||
        expected < 1 ||
        expected > maxBusinessConnections
      )
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
          expectedBusinessSources: 'OUT_OF_RANGE',
        })
    }
    const updated = await repo.updateWorkspace({
      ...(name !== undefined ? { name } : {}),
      ...(baseCurrency !== undefined ? { baseCurrency } : {}),
      ...(timezone !== undefined ? { timezone } : {}),
      ...(locale !== undefined ? { locale } : {}),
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
        ...(baseCurrency !== undefined ? { baseCurrency } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
        ...(locale !== undefined ? { locale } : {}),
        ...(expected !== undefined ? { expectedBusinessSources: expected as number } : {}),
      },
    })
    const updatedValues = await entitlements.resolveValues(updated, now())
    return c.json<WorkspaceSummaryDto>(
      workspaceSummary(updated, role, limit(updatedValues, 'crm.integrations.max')),
    )
  })

  app.get('/workspaces/:workspaceId/team', async (c) => {
    const { repo } = await access(c, 'members.read')
    const workspaceId = repo.workspaceId
    const at = now().toISOString()
    const [memberships, invites, effective] = await Promise.all([
      store.listWorkspaceMemberships(workspaceId),
      store.listWorkspaceInvites(workspaceId),
      resolvedEntitlements(repo),
    ])
    const members = await Promise.all(
      memberships.map(async (membership) => {
        const user = await auth.store.getUser(membership.userId)
        return {
          userId: membership.userId,
          email: user?.email ?? null,
          displayName: user?.displayName ?? membership.userId,
          role: membership.role,
          status: membership.status,
          joinedAt: membership.joinedAt,
        }
      }),
    )
    const openInvites = invites.filter(
      (invite) => invite.acceptedAt === null && invite.revokedAt === null && invite.expiresAt > at,
    )
    return c.json<TeamDto>({
      members,
      invites: openInvites.map((invite) => ({
        id: invite.id,
        email: invite.email,
        role: invite.role,
        expiresAt: invite.expiresAt,
        createdAt: invite.createdAt,
      })),
      capacity: {
        used: memberships.filter(
          (membership) => membership.status === 'active' || membership.status === 'suspended',
        ).length,
        pending: openInvites.length,
        max: limit(effective.values, 'team.maxMembers'),
      },
    })
  })

  app.patch('/workspaces/:workspaceId/team/members/:userId', async (c) => {
    const { repo, role: actorRole } = await access(c, 'members.manage')
    const actorUserId = c.get('userId')
    const targetUserId = c.req.param('userId')
    if (actorUserId === targetUserId)
      throw new HttpError(409, 'SELF_MEMBERSHIP_CHANGE_FORBIDDEN', 'errors.teamConflict')

    const memberships = await store.listWorkspaceMemberships(repo.workspaceId)
    const target = memberships.find((membership) => membership.userId === targetUserId)
    if (!target) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    if (target.role === 'owner')
      throw new HttpError(409, 'OWNER_MEMBERSHIP_IMMUTABLE', 'errors.teamConflict')
    if (actorRole === 'admin' && target.role === 'admin')
      throw new HttpError(403, 'TEAM_ADMIN_PEER_FORBIDDEN', 'errors.forbidden')

    const body = (await jsonObject(c)) as UpdateTeamMemberDto & Record<string, unknown>
    const role = body['role']
    const status = body['status']
    if (
      (role !== undefined && role !== 'admin' && role !== 'member') ||
      (status !== undefined && status !== 'active' && status !== 'suspended') ||
      (role === undefined && status === undefined)
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    if (actorRole !== 'owner' && role === 'admin')
      throw new HttpError(403, 'TEAM_ADMIN_PROMOTION_FORBIDDEN', 'errors.forbidden')

    const updated = await store.updateWorkspaceMembership(repo.workspaceId, targetUserId, {
      ...(role !== undefined ? { role } : {}),
      ...(status !== undefined ? { status } : {}),
    })
    if (!updated) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    const user = await auth.store.getUser(updated.userId)
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: actorUserId,
      action: 'TEAM_MEMBER_UPDATED',
      targetType: 'workspace_membership',
      targetId: updated.id,
      at: now().toISOString(),
      details: {
        targetUserId,
        previousRole: target.role,
        role: updated.role,
        previousStatus: target.status,
        status: updated.status,
      },
    })
    return c.json<TeamMemberDto>({
      userId: updated.userId,
      email: user?.email ?? null,
      displayName: user?.displayName ?? updated.userId,
      role: updated.role,
      status: updated.status,
      joinedAt: updated.joinedAt,
    })
  })

  app.delete('/workspaces/:workspaceId/team/members/:userId', async (c) => {
    const { repo, role: actorRole } = await access(c, 'members.manage')
    const actorUserId = c.get('userId')
    const targetUserId = c.req.param('userId')
    if (actorUserId === targetUserId)
      throw new HttpError(409, 'SELF_MEMBERSHIP_CHANGE_FORBIDDEN', 'errors.teamConflict')

    const target = (await store.listWorkspaceMemberships(repo.workspaceId)).find(
      (membership) => membership.userId === targetUserId,
    )
    if (!target) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    if (target.role === 'owner')
      throw new HttpError(409, 'OWNER_MEMBERSHIP_IMMUTABLE', 'errors.teamConflict')
    if (actorRole === 'admin' && target.role === 'admin')
      throw new HttpError(403, 'TEAM_ADMIN_PEER_FORBIDDEN', 'errors.forbidden')

    const removed = await store.removeWorkspaceMembership(repo.workspaceId, targetUserId)
    if (!removed) throw new HttpError(404, 'MEMBER_NOT_FOUND', 'errors.notFound')
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: actorUserId,
      action: 'TEAM_MEMBER_REMOVED',
      targetType: 'workspace_membership',
      targetId: target.id,
      at: now().toISOString(),
      details: { targetUserId, role: target.role, status: target.status },
    })
    return c.body(null, 204)
  })

  app.post('/workspaces/:workspaceId/team/invites', async (c) => {
    const { repo, role: actorRole } = await access(c, 'members.manage')
    const workspaceId = repo.workspaceId
    const body = (await jsonObject(c)) as CreateWorkspaceInviteDto & Record<string, unknown>
    const email = normalizeEmail(stringField(body, 'email', { max: 254 })!)
    const role = body['role']
    if (!isValidEmail(email) || (role !== 'admin' && role !== 'member'))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    if (actorRole !== 'owner' && role === 'admin')
      throw new HttpError(403, 'TEAM_ADMIN_PROMOTION_FORBIDDEN', 'errors.forbidden')

    const at = now()
    const atIso = at.toISOString()
    const [memberships, effective] = await Promise.all([
      store.listWorkspaceMemberships(workspaceId),
      resolvedEntitlements(repo),
    ])
    const existingUser = await auth.store.findUserByEmail(email)
    if (
      existingUser &&
      memberships.some(
        (membership) =>
          membership.userId === existingUser.id &&
          (membership.status === 'active' || membership.status === 'suspended'),
      )
    )
      throw new HttpError(409, 'MEMBER_ALREADY_EXISTS', 'errors.teamConflict')

    const token = `ait_${randomBytes(32).toString('base64url')}`
    const expiresAt = new Date(at.getTime() + WORKSPACE_INVITE_TTL_MS).toISOString()
    const claim = await store.claimWorkspaceInvite(
      {
        id: `winv_${randomUUID()}`,
        workspaceId,
        email,
        role,
        tokenHash: hashToken(token),
        expiresAt,
        acceptedAt: null,
        revokedAt: null,
        createdBy: c.get('userId'),
        createdAt: atIso,
      },
      limit(effective.values, 'team.maxMembers'),
    )
    if (claim.outcome === 'LIMIT_EXCEEDED')
      throw new HttpError(409, 'LIMIT_EXCEEDED', 'errors.entitlementExceeded')

    let delivery: 'sent' | 'pending' = 'pending'
    const inviter = await auth.store.getUser(c.get('userId'))
    const workspace = await repo.getWorkspace()
    if (options.teamDelivery) {
      try {
        await options.teamDelivery.sendWorkspaceInvitation({
          email,
          inviterName: inviter?.displayName ?? 'AERA',
          workspaceName: workspace.name,
          role,
          token,
          expiresAt,
        })
        delivery = 'sent'
      } catch {
        delivery = 'pending'
      }
    }
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: c.get('userId'),
      action: 'TEAM_INVITE_CREATED',
      targetType: 'workspace_invite',
      targetId: claim.invite.id,
      at: atIso,
      details: {
        emailHash: auth.hashIdentifier(email),
        role,
        delivery,
        replaced: claim.outcome === 'REPLACED',
      },
    })
    if (existingUser) {
      try {
        await notifications.emit({
          id: `ntf_${randomUUID()}`,
          userId: existingUser.id,
          workspaceId,
          type: 'INVITATION',
          severity: 'INFO',
          title: `Приглашение в ${workspace.name}`,
          body: `Вас пригласили в рабочее пространство ${workspace.name}. Ссылка для принятия приглашения отправлена на email.`,
          dedupeKey: `workspace-invite:${claim.invite.id}`,
          createdAt: atIso,
          channels: { email: false, inApp: true },
        })
      } catch (error) {
        console.error(
          `[api] ${c.get('requestId')} invitation notification enqueue failed`,
          error instanceof Error ? error.name : 'unknown',
        )
      }
    }
    return c.json<WorkspaceInviteCreatedDto>(
      {
        invite: {
          id: claim.invite.id,
          email: claim.invite.email,
          role: claim.invite.role,
          expiresAt: claim.invite.expiresAt,
          createdAt: claim.invite.createdAt,
        },
        delivery,
      },
      201,
    )
  })

  app.delete('/workspaces/:workspaceId/team/invites/:inviteId', async (c) => {
    const { repo } = await access(c, 'members.manage')
    const at = now().toISOString()
    const revoked = await store.revokeWorkspaceInvite(repo.workspaceId, c.req.param('inviteId'), at)
    if (!revoked) throw new HttpError(404, 'INVITE_NOT_FOUND', 'errors.notFound')
    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: c.get('userId'),
      action: 'TEAM_INVITE_REVOKED',
      targetType: 'workspace_invite',
      targetId: c.req.param('inviteId'),
      at,
      details: {},
    })
    return c.body(null, 204)
  })

  app.post('/me/invites/accept', async (c) => {
    const userId = await requireVerifiedUser(c)
    const user = await auth.store.getUser(userId)
    if (!user) throw new AuthError('UNAUTHENTICATED')
    const body = (await jsonObject(c)) as AcceptWorkspaceInviteDto & Record<string, unknown>
    const tokenHash = hashToken(stringField(body, 'token', { max: 512 })!)
    const invite = await store.getWorkspaceInviteByTokenHash(tokenHash)
    if (!invite) throw new HttpError(400, 'INVITE_INVALID', 'errors.validation')

    const repo = await store.forWorkspace(invite.workspaceId)
    const effective = await resolvedEntitlements(repo)
    const at = now().toISOString()
    const accepted = await store.acceptWorkspaceInvite({
      tokenHash,
      userId,
      email: user.email,
      at,
      maxMembers: limit(effective.values, 'team.maxMembers'),
    })
    if (accepted.outcome !== 'ACCEPTED') {
      if (accepted.outcome === 'LIMIT_EXCEEDED')
        throw new HttpError(409, 'LIMIT_EXCEEDED', 'errors.entitlementExceeded')
      if (accepted.outcome === 'ALREADY_MEMBER')
        throw new HttpError(409, 'MEMBER_ALREADY_EXISTS', 'errors.teamConflict')
      throw new HttpError(400, 'INVITE_INVALID', 'errors.validation')
    }

    await repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId: userId,
      action: 'TEAM_INVITE_ACCEPTED',
      targetType: 'workspace_invite',
      targetId: accepted.invite.id,
      at,
      details: { role: accepted.membership.role },
    })
    return c.json<WorkspaceInviteAcceptedDto>({
      workspaceId: accepted.membership.workspaceId,
      role: accepted.membership.role as 'admin' | 'member',
    })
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

  app.get('/workspaces/:workspaceId/dashboard', async (c) => {
    const { repo, role } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    const [records, jobs] = await Promise.all([repo.listRecords(), repo.listSyncJobs()])
    const latest = latestJobs(jobs)
    const at = now()
    const workspaceValues = await entitlements.resolveValues(analysis.workspace, at)
    return c.json<DashboardDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      workspace: workspaceSummary(
        analysis.workspace,
        role,
        limit(workspaceValues, 'crm.integrations.max'),
      ),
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
    const { repo } = await access(c, 'analytics.read')
    const analysis = await analysisFor(c, repo)
    return c.json<FunnelDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      stages: analysis.current.funnel,
      metrics: metricsDto(analysis, FUNNEL_METRICS),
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
    })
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
      daily: analysis.current.revenue.daily,
      byConnection: analysis.current.revenue.byConnection,
      byProduct: analysis.current.revenue.byProduct,
      conflicts: [...conflictCounts].map(([concept, count]) => ({ concept, count })),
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
    const business = connections.filter(
      (conn) => conn.kind === 'business' && conn.health.status !== 'disconnected',
    )
    const effective = await resolvedEntitlements(repo)
    return c.json<ConnectionsDto>({
      businessSlots: {
        used: business.length,
        max: limit(effective.values, 'crm.integrations.max'),
      },
      connections: connections
        .filter((conn) => conn.health.status !== 'disconnected')
        .map((conn) => connectionDto(conn, records, at, latest.get(conn.id))),
    })
  })

  app.post('/workspaces/:workspaceId/connections/:connectionId/sync', async (c) => {
    const { repo } = await access(c, 'integrations.manage')
    const effective = await resolvedEntitlements(repo)
    requireWriteAccess(effective.accessMode)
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
    businessConnectionLimit,
    integrationWriteAccess,
    ...(options.onSyncEnqueued ? { onSyncEnqueued: options.onSyncEnqueued } : {}),
  })

  // Payment provider webhook: signature-authenticated, never by browser/session state.
  app.post('/webhooks/payment-provider', async (c) => {
    const rawBody = await c.req.text()
    const headers: Record<string, string | undefined> = {}
    c.req.raw.headers.forEach((value, key) => {
      headers[key] = value
    })
    const result = await payments.handleWebhook({ headers, rawBody }, now())
    return c.json({ accepted: true, ...result })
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
