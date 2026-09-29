import {
  DASHBOARD_LAYOUT_SCHEMA_VERSION,
  MVP_ENTITLEMENTS,
  OVERVIEW_KPI_METRIC_KEYS,
  OVERVIEW_WIDGET_INSTANCE_IDS,
  OVERVIEW_WIDGET_LAYOUT_CONTRACTS,
  OVERVIEW_WIDGET_TYPES,
} from '@aera/domain'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type {
  BootstrapDto,
  ConnectionsDto,
  DashboardDto,
  DashboardLayoutResponseDto,
  DataQualityDto,
  InsightsDto,
  MeDto,
  AuthSessionDto,
  HealthDto,
  RevenueDto,
  SourcesDto,
} from '@aera/contracts'
import { ru } from '@aera/ui/messages'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApp } from './app'
import { bootstrapDemoApi } from './bootstrap'
import { RateLimiter } from './rate-limit'

const ORIGIN = 'http://localhost:1420'
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const auth = () => ({ authorization: `Bearer ${token}` })
const get = (path: string, headers: Record<string, string> = auth()) =>
  ctx.app.request(`/v1${path}`, { headers })

function canonicalOverviewLayout() {
  return {
    dashboardId: 'overview' as const,
    schemaVersion: DASHBOARD_LAYOUT_SCHEMA_VERSION,
    widgets: OVERVIEW_WIDGET_TYPES.map((type) => {
      const contract = OVERVIEW_WIDGET_LAYOUT_CONTRACTS[type]
      return {
        id: OVERVIEW_WIDGET_INSTANCE_IDS[type],
        type,
        x: contract.defaultX,
        y: contract.defaultY,
        w: contract.defaultW,
        h: contract.defaultH,
        visible: true,
        config:
          type === 'kpi_strip'
            ? { metricKeys: OVERVIEW_KPI_METRIC_KEYS.slice(0, 4) }
            : type === 'connection_health' || type === 'recent_activity'
              ? { maxRows: 5 }
              : {},
        widgetVersion: contract.version,
      }
    }),
  }
}

beforeAll(async () => {
  ctx = await bootstrapDemoApi({ corsOrigins: [ORIGIN], buildSha: 'abcdef1' })
  const at = new Date().toISOString()
  for (const [id, name] of [
    ['user_viewer', 'Member'],
    ['user_layout_viewer', 'Layout Member'],
    ['user_admin', 'Admin'],
  ] as const) {
    await ctx.auth.store.ensureUser({
      id,
      email: `${id}@aera.invalid`,
      displayName: name,
      firstName: name,
      lastName: null,
      emailVerifiedAt: at,
      status: 'ACTIVE',
      createdAt: at,
      updatedAt: at,
      disabledAt: null,
    })
  }
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await res.json()) as AuthSessionDto).accessToken
})

describe('api: auth and tenancy', () => {
  it('health is public and identifies the exact build when supplied', async () => {
    const response = await ctx.app.request('/v1/health')
    expect(response.status).toBe(200)
    expect((await response.json()) as HealthDto).toMatchObject({
      status: 'ok',
      version: '0.1.0',
      commitSha: 'abcdef1',
    })
  })

  it('exposes a public synthetic REST fixture without tenant data or secrets', async () => {
    const response = await ctx.app.request('/v1/self-test/orders', {
      headers: { authorization: 'Bearer deliberately-not-a-session' },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      source: string
      synthetic: boolean
      items: Array<Record<string, unknown>>
    }
    expect(body.source).toBe('aera-self-test')
    expect(body.synthetic).toBe(true)
    expect(body.items).toHaveLength(8)
    expect(body.items.map((item) => item['id'])).toEqual([
      'aera-order-001',
      'aera-order-002',
      'aera-order-003',
      'aera-order-004',
      'aera-order-005',
      'aera-order-006',
      'aera-order-007',
      'aera-order-008',
    ])
    for (const item of body.items) {
      expect(item).toMatchObject({
        synthetic: true,
        currency: 'RUB',
      })
      expect(typeof item['amount']).toBe('number')
      expect(typeof item['status']).toBe('string')
      expect(typeof item['created_at']).toBe('string')
      expect(typeof item['updated_at']).toBe('string')
      expect(JSON.stringify(item)).not.toMatch(/token|secret|password|access[_-]?key/i)
    }
  })

  it('rejects requests without a session', async () => {
    expect((await get('/me', {})).status).toBe(401)
    expect((await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard`, {})).status).toBe(401)
  })

  it('lists only the caller workspaces', async () => {
    const me = (await (await get('/me')).json()) as MeDto
    expect(me.workspaces.map((w) => w.id)).toEqual([DEMO_WORKSPACE_ID])
    expect(me.workspaces[0]?.isDemo).toBe(true)
  })

  it('bootstraps the active organization and effective owner permissions in one request', async () => {
    const response = await get('/bootstrap')
    expect(response.status).toBe(200)
    const bootstrap = (await response.json()) as BootstrapDto
    expect(bootstrap.state).toBe('WORKSPACE_READY')
    expect(bootstrap.organization?.id).toBe(DEMO_WORKSPACE_ID)
    expect(bootstrap.organizations.map((item) => item.id)).toEqual([DEMO_WORKSPACE_ID])
    expect(bootstrap.membership).toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_demo_owner',
      role: 'owner',
      status: 'active',
      invitedAt: null,
    })
    expect(bootstrap.membership?.id).toMatch(/^mem_/)
    expect(bootstrap.membership?.joinedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(bootstrap.membership?.permissions).toContain('billing.manage')
    expect(bootstrap.membership?.permissions).toContain('integrations.manage')
    expect(bootstrap.entitlements?.accessMode).toBe('FULL')
    expect(bootstrap.entitlements?.values['crm.integrations.max']).toBeGreaterThan(0)
  })

  it('exposes the same effective entitlements through /me/entitlements', async () => {
    const response = await get(`/me/entitlements?workspaceId=${DEMO_WORKSPACE_ID}`)
    expect(response.status).toBe(200)
    const snapshot = await response.json()
    expect(snapshot).toMatchObject({
      accessMode: 'FULL',
      values: {
        'analytics.dashboard': true,
        'crm.integrations.max': MVP_ENTITLEMENTS.maxBusinessConnections,
        'history.days': MVP_ENTITLEMENTS.historyDays,
      },
    })
  })

  it('a workspace id without membership grants nothing', async () => {
    await ctx.runtime.store.createWorkspace({
      id: 'ws_other',
      name: 'Other',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    expect((await get('/workspaces/ws_other/dashboard')).status).toBe(404)
    expect((await get('/workspaces/ws_other/connections')).status).toBe(404)
  })

  it('members can read analytics but cannot manage integrations, and suspension fails closed', async () => {
    const member = await ctx.auth.issueSession('user_viewer', 'test')
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_viewer',
      role: 'member',
    })
    const headers = { authorization: `Bearer ${member.accessToken}` }

    expect(
      (await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard`, { headers }))
        .status,
    ).toBe(200)
    expect(
      (await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`, { headers }))
        .status,
    ).toBe(403)
    expect(
      (
        await ctx.app.request(
          `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections/${DEMO_CONNECTIONS.crm}/sync`,
          { method: 'POST', headers },
        )
      ).status,
    ).toBe(403)

    const bootstrap = (await (
      await ctx.app.request('/v1/bootstrap', { headers })
    ).json()) as BootstrapDto
    expect(bootstrap.membership?.role).toBe('member')
    expect(bootstrap.membership?.permissions).toContain('analytics.read')
    expect(bootstrap.membership?.permissions).not.toContain('integrations.manage')

    const [beforeSuspend] = (await ctx.runtime.store.listMemberships('user_viewer')).filter(
      (membership) => membership.workspaceId === DEMO_WORKSPACE_ID,
    )
    expect(beforeSuspend?.status).toBe('active')

    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_viewer',
      role: 'member',
      status: 'suspended',
    })
    const [afterSuspend] = (await ctx.runtime.store.listMemberships('user_viewer')).filter(
      (membership) => membership.workspaceId === DEMO_WORKSPACE_ID,
    )
    expect(afterSuspend).toMatchObject({
      id: beforeSuspend?.id,
      createdAt: beforeSuspend?.createdAt,
      joinedAt: beforeSuspend?.joinedAt,
      status: 'suspended',
    })
    expect(
      (await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard`, { headers }))
        .status,
    ).toBe(404)
  })

  it('admins manage integrations without inheriting owner billing authority', async () => {
    const admin = await ctx.auth.issueSession('user_admin', 'test')
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_admin',
      role: 'admin',
    })
    const headers = { authorization: `Bearer ${admin.accessToken}` }
    const bootstrap = (await (
      await ctx.app.request('/v1/bootstrap', { headers })
    ).json()) as BootstrapDto

    expect(bootstrap.membership?.permissions).toContain('integrations.manage')
    expect(bootstrap.membership?.permissions).toContain('members.manage')
    expect(bootstrap.membership?.permissions).not.toContain('billing.manage')
    expect(bootstrap.membership?.permissions).not.toContain('workspace.delete')

    expect(
      (await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/connections`, { headers }))
        .status,
    ).toBe(200)
  })

  it('owners enqueue sync instead of blocking on the provider', async () => {
    const res = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections/${DEMO_CONNECTIONS.crm}/sync`,
      { method: 'POST', headers: auth() },
    )
    expect(res.status).toBe(202)
    const body = (await res.json()) as { jobId: string; state: string }
    expect(body.state).toBe('queued')
    await ctx.syncIdle()
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect((await repo.getSyncJob(body.jobId))?.state).toBe('succeeded')
  })

  it('repeated sync clicks while a sync is pending return the same job', async () => {
    // No in-process drain: models production, where only the worker executes jobs.
    const app = createApp({
      runtime: ctx.runtime,
      auth: ctx.auth,
      trackingSites: new Map(),
      corsOrigins: [],
    })
    const click = async () =>
      (await (
        await app.request(
          `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections/${DEMO_CONNECTIONS.crm}/sync`,
          { method: 'POST', headers: auth() },
        )
      ).json()) as { jobId: string; state: string }
    const sequential = [await click(), await click()]
    const concurrent = await Promise.all([click(), click(), click()])
    const jobIds = new Set([...sequential, ...concurrent].map((r) => r.jobId))
    expect(jobIds.size).toBe(1)
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const pending = (await repo.listSyncJobs(DEMO_CONNECTIONS.crm)).filter(
      (j) => j.state === 'queued',
    )
    expect(pending.map((j) => j.id)).toEqual([...jobIds])
    await repo.saveSyncJob({ ...pending[0]!, state: 'succeeded' })
  })

  it('logout revokes the session', async () => {
    const s = await ctx.auth.issueSession('user_demo_owner', 'test')
    await ctx.app.request('/v1/auth/logout', {
      method: 'POST',
      headers: { authorization: `Bearer ${s.accessToken}` },
    })
    expect((await get('/me', { authorization: `Bearer ${s.accessToken}` })).status).toBe(401)
  })
})

describe('api: personal dashboard layouts', () => {
  it('starts empty, persists the authenticated user layout, and returns it again', async () => {
    const path = `/workspaces/${DEMO_WORKSPACE_ID}/dashboard-layouts/overview`
    const empty = (await (await get(path)).json()) as DashboardLayoutResponseDto
    expect(empty.layout).toBeNull()

    const layout = canonicalOverviewLayout()
    layout.widgets.find((item) => item.type === 'performance')!.visible = false
    const savedResponse = await ctx.app.request(`/v1${path}`, {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify(layout),
    })
    expect(savedResponse.status).toBe(200)
    const saved = (await savedResponse.json()) as DashboardLayoutResponseDto
    expect(saved.layout?.widgets.find((item) => item.type === 'performance')?.visible).toBe(false)
    expect(saved.layout?.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    const reloaded = (await (await get(path)).json()) as DashboardLayoutResponseDto
    expect(reloaded.layout).toEqual(saved.layout)
  })

  it('isolates layouts by user inside the same workspace', async () => {
    const viewer = await ctx.auth.issueSession('user_layout_viewer', 'test')
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_layout_viewer',
      role: 'member',
    })
    const path = `/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard-layouts/overview`
    const headers = { authorization: `Bearer ${viewer.accessToken}` }

    const initial = (await (
      await ctx.app.request(path, { headers })
    ).json()) as DashboardLayoutResponseDto
    expect(initial.layout).toBeNull()

    const personal = canonicalOverviewLayout()
    personal.widgets.find((item) => item.type === 'recent_activity')!.visible = false
    const saved = await ctx.app.request(path, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(personal),
    })
    expect(saved.status).toBe(200)

    const owner = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard-layouts/overview`)
    ).json()) as DashboardLayoutResponseDto
    expect(owner.layout?.widgets.find((item) => item.type === 'recent_activity')?.visible).toBe(
      true,
    )
  })

  it('keeps the same user layout isolated between workspaces', async () => {
    const workspaceId = 'ws_layout_other'
    await ctx.runtime.store.createWorkspace({
      id: workspaceId,
      name: 'Layout Other',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    await ctx.runtime.store.addMembership({
      workspaceId,
      userId: 'user_demo_owner',
      role: 'owner',
    })

    const otherLayout = canonicalOverviewLayout()
    otherLayout.widgets.find((item) => item.type === 'data_quality')!.visible = false
    const otherPath = `/v1/workspaces/${workspaceId}/dashboard-layouts/overview`
    const saved = await ctx.app.request(otherPath, {
      method: 'PUT',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify(otherLayout),
    })
    expect(saved.status).toBe(200)

    const demo = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard-layouts/overview`)
    ).json()) as DashboardLayoutResponseDto
    const other = (await (
      await ctx.app.request(otherPath, { headers: auth() })
    ).json()) as DashboardLayoutResponseDto

    expect(demo.layout?.widgets.find((item) => item.type === 'data_quality')?.visible).toBe(true)
    expect(other.layout?.widgets.find((item) => item.type === 'data_quality')?.visible).toBe(false)
  })

  it('does not accept another workspace id without membership', async () => {
    const response = await ctx.app.request('/v1/workspaces/ws_other/dashboard-layouts/overview', {
      method: 'GET',
      headers: auth(),
    })
    expect(response.status).toBe(404)
  })
})

describe('api: CORS', () => {
  it('allows configured desktop origins only', async () => {
    const ok = await ctx.app.request('/v1/health', { headers: { origin: ORIGIN } })
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(ok.headers.get('cross-origin-resource-policy')).toBeNull()
    const bad = await ctx.app.request('/v1/health', { headers: { origin: 'https://evil.example' } })
    expect(bad.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('preflights PATCH from the desktop origin', async () => {
    const res = await ctx.app.request('/v1/workspaces/ws_x', {
      method: 'OPTIONS',
      headers: {
        origin: ORIGIN,
        'access-control-request-method': 'PATCH',
        'access-control-request-headers': 'authorization,content-type,x-aera-client',
      },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(res.headers.get('access-control-allow-methods') ?? '').toMatch(/PATCH/)
    expect(res.headers.get('access-control-allow-headers') ?? '').toMatch(/x-aera-client/)
  })
})

describe('api: dashboard and analytics', () => {
  it('dashboard returns up to four capability-driven KPIs with trust classes', async () => {
    const res = await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard`)
    expect(res.status).toBe(200)
    const dto = (await res.json()) as DashboardDto
    expect(dto.kpis.map((k) => k.key)).toEqual([
      'verified_paid_revenue',
      'completed_outcomes',
      'lead_to_completed_rate',
      'revenue_attribution_coverage',
    ])
    expect(dto.kpis[0]?.trust).toBe('VERIFIED')
    expect(dto.kpis[0]?.revenueType).toBe('VERIFIED_PAID_REVENUE')
    expect(dto.funnel.find((stage) => stage.key === 'sessions')?.trust).toBe('OBSERVED')
    expect(dto.connections).toHaveLength(4)
    expect(dto.insights.length).toBeGreaterThan(0)
    expect(dto.insights.length).toBeLessThanOrEqual(3)
  })

  it('never leaks credentials or provider identifiers', async () => {
    const body = await (await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard`)).text()
    const connections = await (await get(`/workspaces/${DEMO_WORKSPACE_ID}/connections`)).text()
    for (const text of [body, connections]) {
      expect(text).not.toContain('demo-token')
      expect(text).not.toContain('whsec_')
      expect(text).not.toMatch(/accessToken|webhookSecret|ciphertext/)
    }
  })

  it('connections report slots, freshness and staleness', async () => {
    const dto = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/connections`)
    ).json()) as ConnectionsDto
    expect(dto.businessSlots).toEqual({ used: 3, max: 3 })
    const booking = dto.connections.find((c) => c.id === DEMO_CONNECTIONS.booking)
    expect(booking?.stale).toBe(true)
    expect(dto.connections.find((c) => c.id === DEMO_CONNECTIONS.tracking)?.kind).toBe('auxiliary')
  })

  it('revenue keeps expected and paid separate', async () => {
    const dto = (await (await get(`/workspaces/${DEMO_WORKSPACE_ID}/revenue`)).json()) as RevenueDto
    const paid = dto.metrics.find((m) => m.key === 'verified_paid_revenue')
    const expected = dto.metrics.find((m) => m.key === 'expected_revenue')
    expect(paid?.revenueType).toBe('VERIFIED_PAID_REVENUE')
    expect(expected?.revenueType).toBe('EXPECTED_REVENUE')
    expect(paid?.value).not.toBe(expected?.value)
  })

  it('sources include an explicit unattributed row', async () => {
    const dto = (await (await get(`/workspaces/${DEMO_WORKSPACE_ID}/sources`)).json()) as SourcesDto
    expect(dto.rows.some((r) => !r.attributed)).toBe(true)
    expect(dto.coverage.key).toBe('revenue_attribution_coverage')
  })

  it('data quality exposes issues as message keys', async () => {
    const dto = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/data-quality`)
    ).json()) as DataQualityDto
    expect(dto.issues.length).toBeGreaterThan(0)
    expect(dto.issues.every((i) => i.messageKey.length > 0)).toBe(true)
    expect(dto.attributionCoverage.level).toBe('warning')
  })

  it('validates periods', async () => {
    expect((await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard?days=7`)).status).toBe(200)
    expect((await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard?days=13`)).status).toBe(400)
    expect((await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard?days=365`)).status).toBe(400)
    expect(
      (await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard?from=2026-01-02&to=2026-01-01`))
        .status,
    ).toBe(400)
  })
})

describe('api: i18n coverage', () => {
  it('every message key the API emits exists in the Russian catalog', async () => {
    const dq = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/data-quality`)
    ).json()) as DataQualityDto
    const insights = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/insights`)
    ).json()) as InsightsDto
    const dashboard = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/dashboard`)
    ).json()) as DashboardDto
    const keys = [
      ...dq.issues.flatMap((i) => [
        i.messageKey,
        i.recommendedActionKey,
        `dq.section.${i.section}`,
        `severity.${i.severity}`,
      ]),
      ...insights.insights.flatMap((i) => [i.titleKey, `severity.${i.severity}`]),
      ...dashboard.kpis.flatMap((k) => [`metric.${k.key}`, `trust.${k.trust}`]),
      ...dashboard.summary.flatMap((k) => [`metric.${k.key}`, `trust.${k.trust}`]),
      ...dashboard.funnel.map((s) => `funnel.${s.key}`),
      ...dashboard.connections.map((c) => `status.${c.status}`),
    ]
    const missing = [...new Set(keys)].filter((k) => !(k in ru))
    expect(missing).toEqual([])
  })
})

describe('api: webhooks', () => {
  it('rejects unsigned webhooks', async () => {
    const res = await ctx.app.request(`/v1/webhooks/${DEMO_WORKSPACE_ID}/${DEMO_CONNECTIONS.crm}`, {
      method: 'POST',
      body: '{}',
    })
    expect(res.status).toBe(401)
  })

  it('accepts a signed webhook once; the replay is a duplicate', async () => {
    ctx.dataset.crm.upsert(
      'deal',
      'D-webhook-1',
      { status: 'new', price: 500_000, currency: 'RUB' },
      { webhook: true },
    )
    const [request] = ctx.dataset.crm.drainWebhooks()
    const send = () =>
      ctx.app.request(`/v1/webhooks/${DEMO_WORKSPACE_ID}/${DEMO_CONNECTIONS.crm}`, {
        method: 'POST',
        headers: request!.headers as Record<string, string>,
        body: request!.body,
      })
    const first = (await (await send()).json()) as { accepted: number; duplicates: number }
    const second = (await (await send()).json()) as { accepted: number; duplicates: number }
    expect(first.accepted).toBe(1)
    expect(second).toEqual({ accepted: 0, duplicates: 1 })
  })
})

describe('api: tracking intake', () => {
  const event = (id: string) => ({
    site_key: ctx.dataset.siteKey,
    aera_session_id: 'sess_api_test_1',
    event_id: id,
    type: 'page_view',
    occurred_at: new Date().toISOString(),
    utm: { source: 'newsletter', medium: 'email' },
  })

  it('accepts valid events from the configured site origin without credentials', async () => {
    const res = await ctx.app.request('/v1/tracking/collect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://client-site.example' },
      body: JSON.stringify({ siteKey: ctx.dataset.siteKey, events: [event('e1'), { junk: true }] }),
    })
    expect(res.status).toBe(202)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    expect(await res.json()).toEqual({ accepted: 1, rejected: 1 })
  })

  it('rejects events from a domain outside the site allowlist', async () => {
    const res = await ctx.app.request('/v1/tracking/collect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ siteKey: ctx.dataset.siteKey, events: [event('evil-1')] }),
    })
    expect(res.status).toBe(403)
  })

  it('bounds rate-limit state so spoofed client keys cannot grow it', () => {
    const limiter = new RateLimiter(() => new Date(0), 1, 60_000, 2)
    expect(limiter.allow('a')).toBe(true)
    expect(limiter.allow('a')).toBe(false)
    expect(limiter.allow('b')).toBe(true)
    expect(limiter.allow('spoofed-c')).toBe(false)
  })

  it('without persisted site configuration (production), tracking intake stays closed', async () => {
    const app = createApp({
      runtime: ctx.runtime,
      auth: ctx.auth,
      trackingSites: new Map(),
      corsOrigins: [],
    })
    const res = await app.request('/v1/tracking/collect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://client-site.example' },
      body: JSON.stringify({ siteKey: ctx.dataset.siteKey, events: [event('after-restart')] }),
    })
    expect(res.status).toBe(400)
  })

  it('a site with an empty origin allowlist accepts no origin', async () => {
    const app = createApp({
      runtime: ctx.runtime,
      auth: ctx.auth,
      trackingSites: new Map([
        [
          ctx.dataset.siteKey,
          {
            workspaceId: DEMO_WORKSPACE_ID,
            connectionId: DEMO_CONNECTIONS.tracking,
            allowedOrigins: [],
          },
        ],
      ]),
      corsOrigins: [],
    })
    for (const headers of [
      { 'content-type': 'application/json', origin: 'https://client-site.example' },
      { 'content-type': 'application/json' },
    ]) {
      const res = await app.request('/v1/tracking/collect', {
        method: 'POST',
        headers,
        body: JSON.stringify({ siteKey: ctx.dataset.siteKey, events: [event('open-1')] }),
      })
      expect(res.status).toBe(403)
    }
  })

  it('rejects unknown site keys', async () => {
    const res = await ctx.app.request('/v1/tracking/collect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ siteKey: 'nope', events: [event('e2')] }),
    })
    expect(res.status).toBe(400)
  })
})
