import { randomUUID } from 'node:crypto'
import type { BillingService } from '@aera/billing'
import { parseTrackingEvent, type TrackingEvent } from '@aera/connector-aera-tracking'
import { ConnectorError } from '@aera/connector-sdk'
import type {
  ApiErrorDto,
  BillingAccountDto,
  CheckoutDto,
  ConnectionsDto,
  DashboardDto,
  DataQualityDto,
  FunnelDto,
  HealthDto,
  InsightsDto,
  MeDto,
  RevenueDto,
  SessionDto,
  SourcesDto,
  TrackingAcceptedDto,
} from '@aera/contracts'
import { roleAllows, publicCatalog, type WorkspaceRole } from '@aera/domain'
import { enqueueSyncJob, type TenantStore, type WorkspaceRepository } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { analyzeWorkspace, selectHomeKpis, type WorkspaceAnalysis } from '@aera/semantic-layer'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { cors } from 'hono/cors'
import { secureHeaders } from 'hono/secure-headers'
import { parsePeriods, PeriodError } from './period'
import {
  connectionDto,
  dataQualityDto,
  insightDtos,
  metricsDto,
  sourceRowDto,
  workspaceSummary,
} from './present'
import { RateLimiter, SessionStore } from './sessions'
import { accountDto, mapBillingError, parseCheckout, usageContextFor } from './billing-http'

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
] as const

const MAX_TRACKING_EVENTS = 50

export type ApiOptions = {
  runtime: IntegrationRuntime
  users: ReadonlyMap<string, { displayName: string }>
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
  /** When set, POST /auth/demo-session issues a session for this user (demo builds only). */
  demoUserId?: string
  /**
   * Called after a sync job is persisted. Production leaves this unset (apps/worker executes
   * the queue); the single-process demo uses it to run the job in-process.
   */
  onSyncEnqueued?: (workspaceId: string) => void
  now?: () => Date
  sessions?: SessionStore
  billing?: BillingService
}

type Env = { Variables: { requestId: string; userId: string } }

class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503,
    readonly code: string,
    readonly messageKey: string,
  ) {
    super(code)
  }
}

function bearer(header: string | undefined): string | undefined {
  if (!header?.startsWith('Bearer ')) return undefined
  return header.slice('Bearer '.length).trim() || undefined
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
  const sessions = options.sessions ?? new SessionStore(now)
  const store: TenantStore = options.runtime.store
  const trackingLimiter = new RateLimiter(now, 600, 60_000)
  const trackingSiteLimiter = new RateLimiter(now, 6_000, 60_000)
  const startedAt = now().getTime()
  const app = new Hono<Env>().basePath('/v1')

  app.use('*', async (c, next) => {
    c.set('requestId', randomUUID())
    await next()
    c.header('x-request-id', c.get('requestId'))
  })
  app.use('*', secureHeaders())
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
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE'],
      allowHeaders: ['authorization', 'content-type'],
      exposeHeaders: ['x-request-id'],
      maxAge: 600,
    })(c, next)
  })

  app.onError((err, c) => {
    const requestId = c.get('requestId') ?? 'unknown'
    if (err instanceof HttpError) {
      return c.json<ApiErrorDto>(
        { error: { code: err.code, messageKey: err.messageKey, requestId } },
        err.status,
      )
    }
    const billing = mapBillingError(err)
    if (billing) {
      return c.json<ApiErrorDto>(
        { error: { code: billing.code, messageKey: billing.messageKey, requestId } },
        billing.status,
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

  const requireUser = (c: Context<Env>): string => {
    const session = sessions.resolve(bearer(c.req.header('authorization')))
    if (!session) throw new HttpError(401, 'UNAUTHENTICATED', 'errors.unauthenticated')
    c.set('userId', session.userId)
    return session.userId
  }

  /** Membership is resolved server-side from the session; a workspace id alone grants nothing. */
  const access = async (
    c: Context<Env>,
    minRole: WorkspaceRole = 'viewer',
  ): Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }> => {
    const userId = requireUser(c)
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

  app.get('/health', (c) =>
    c.json<HealthDto>({
      status: 'ok',
      version: API_BUILD_VERSION,
      uptimeSeconds: Math.round((now().getTime() - startedAt) / 1000),
    }),
  )

  const billing = () => {
    if (!options.billing) throw new HttpError(503, 'BILLING_UNAVAILABLE', 'billing.unavailable')
    return options.billing
  }

  app.get('/pricing', (c) => {
    const catalog = options.billing?.catalog() ?? publicCatalog()
    return c.json({
      ...catalog,
      providerConfigured: options.billing?.configured ?? false,
    })
  })

  app.post('/billing/webhooks', async (c) => {
    const rawBody = await c.req.text()
    const headers: Record<string, string | undefined> = {}
    c.req.raw.headers.forEach((value, key) => (headers[key] = value))
    await billing().handleWebhook({ headers, rawBody }, now())
    return c.json({ ok: true })
  })

  app.get('/workspaces/:workspaceId/billing', async (c) => {
    const { repo, role } = await access(c)
    const overview = await billing().overview(
      repo.workspaceId,
      now(),
      await usageContextFor(store, repo.workspaceId),
    )
    if (!overview) throw new HttpError(404, 'BILLING_NOT_STARTED', 'billing.notStarted')
    const dto = accountDto(overview, now())
    if (role === 'viewer') {
      return c.json<BillingAccountDto>({
        ...dto,
        invoices: [],
      })
    }
    return c.json<BillingAccountDto>(dto)
  })

  app.post('/workspaces/:workspaceId/billing/start-trial', async (c) => {
    const { repo } = await access(c, 'admin')
    await billing().startTrial(repo.workspaceId, c.get('userId'), now())
    const overview = await billing().overview(
      repo.workspaceId,
      now(),
      await usageContextFor(store, repo.workspaceId),
    )
    return c.json(accountDto(overview!, now()), 201)
  })

  app.post('/workspaces/:workspaceId/billing/preview', async (c) => {
    const { repo } = await access(c, 'admin')
    const quote = await billing().preview(
      repo.workspaceId,
      parseCheckout(await c.req.json()),
      now(),
      await usageContextFor(store, repo.workspaceId),
    )
    return c.json(quote)
  })

  app.post('/workspaces/:workspaceId/billing/checkout', async (c) => {
    const { repo } = await access(c, 'admin')
    const session = await billing().checkout(
      repo.workspaceId,
      parseCheckout(await c.req.json()),
      now(),
      { successUrl: 'aera://billing/success', cancelUrl: 'aera://billing/cancel' },
      await usageContextFor(store, repo.workspaceId),
    )
    return c.json<CheckoutDto>({ id: session.id, url: session.url, quote: session.quote })
  })

  app.post('/workspaces/:workspaceId/billing/cancel', async (c) => {
    const { repo } = await access(c, 'admin')
    await billing().scheduleCancel(repo.workspaceId, c.get('userId'), now())
    const overview = await billing().overview(
      repo.workspaceId,
      now(),
      await usageContextFor(store, repo.workspaceId),
    )
    return c.json(accountDto(overview!, now()))
  })

  app.post('/workspaces/:workspaceId/billing/reactivate', async (c) => {
    const { repo } = await access(c, 'admin')
    await billing().reactivate(repo.workspaceId, c.get('userId'), now())
    const overview = await billing().overview(
      repo.workspaceId,
      now(),
      await usageContextFor(store, repo.workspaceId),
    )
    return c.json(accountDto(overview!, now()))
  })

  app.post('/auth/demo-session', (c) => {
    if (!options.demoUserId) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const session = sessions.issue(options.demoUserId)
    return c.json<SessionDto>({
      token: session.token,
      expiresAt: new Date(session.expiresAt).toISOString(),
    })
  })

  app.post('/auth/logout', (c) => {
    const token = bearer(c.req.header('authorization'))
    if (token) sessions.revoke(token)
    return c.body(null, 204)
  })

  app.get('/me', async (c) => {
    const userId = requireUser(c)
    const memberships = await store.listMemberships(userId)
    const workspaces = await Promise.all(
      memberships.map(async (m) =>
        workspaceSummary(await (await store.forWorkspace(m.workspaceId)).getWorkspace(), m.role),
      ),
    )
    return c.json<MeDto>({
      user: { id: userId, displayName: options.users.get(userId)?.displayName ?? userId },
      workspaces,
    })
  })

  app.get('/workspaces/:workspaceId/dashboard', async (c) => {
    const { repo, role } = await access(c)
    const analysis = await analysisFor(c, repo)
    const records = await repo.listRecords()
    const at = now()
    return c.json<DashboardDto>({
      period: analysis.current.period,
      comparison: analysis.comparison.period,
      workspace: workspaceSummary(analysis.workspace, role),
      kpis: metricsDto(analysis, selectHomeKpis(analysis.connections)),
      funnel: analysis.current.funnel,
      topSources: analysis.current.sources.slice(0, 5).map(sourceRowDto),
      insights: insightDtos(analysis).slice(0, 3),
      connections: analysis.connections.map((conn) => connectionDto(conn, records, at)),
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
    const [workspace, connections, records] = await Promise.all([
      repo.getWorkspace(),
      repo.listConnections(),
      repo.listRecords(),
    ])
    const at = now()
    const business = connections.filter(
      (conn) => conn.kind === 'business' && conn.health.status !== 'disconnected',
    )
    return c.json<ConnectionsDto>({
      businessSlots: { used: business.length, max: workspace.entitlements.maxBusinessConnections },
      connections: connections.map((conn) => connectionDto(conn, records, at)),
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
    if (options.billing) {
      const account = await options.billing.getAccount(repo.workspaceId, now())
      if (account && !account.exempt) {
        const overview = await options.billing.overview(
          repo.workspaceId,
          now(),
          await usageContextFor(store, repo.workspaceId),
        )
        if (overview && !overview.entitlements.writesAllowed)
          throw new HttpError(409, 'BILLING_PAUSED', 'billing.paused')
      }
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
