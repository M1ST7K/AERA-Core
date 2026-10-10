import { MVP_ENTITLEMENTS } from '@aera/domain'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime'
import type {
  ConnectionsDto,
  DashboardDto,
  DataQualityDto,
  InsightsDto,
  MeDto,
  RevenueDto,
  SessionDto,
  SourcesDto,
} from '@aera/contracts'
import { ru } from '@aera/ui/messages'
import { beforeAll, describe, expect, it } from 'vitest'
import { createApp } from './app'
import { bootstrapDemoApi } from './bootstrap'
import { RateLimiter } from './sessions'

const ORIGIN = 'http://localhost:1420'
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const auth = () => ({ authorization: `Bearer ${token}` })
const get = (path: string, headers: Record<string, string> = auth()) =>
  ctx.app.request(`/v1${path}`, { headers })

beforeAll(async () => {
  ctx = await bootstrapDemoApi({ corsOrigins: [ORIGIN] })
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await res.json()) as SessionDto).token
})

describe('api: auth and tenancy', () => {
  it('health is public', async () => {
    expect((await ctx.app.request('/v1/health')).status).toBe(200)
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

  it('viewers cannot trigger sync', async () => {
    const viewer = ctx.sessions.issue('user_viewer')
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_viewer',
      role: 'viewer',
    })
    const res = await ctx.app.request(
      `/v1/workspaces/${DEMO_WORKSPACE_ID}/connections/${DEMO_CONNECTIONS.crm}/sync`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${viewer.token}` },
      },
    )
    expect(res.status).toBe(403)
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
      sessions: ctx.sessions,
      users: new Map(),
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
    const s = ctx.sessions.issue('user_demo_owner')
    await ctx.app.request('/v1/auth/logout', {
      method: 'POST',
      headers: { authorization: `Bearer ${s.token}` },
    })
    expect((await get('/me', { authorization: `Bearer ${s.token}` })).status).toBe(401)
  })
})

describe('api: CORS', () => {
  it('allows configured desktop origins only', async () => {
    const ok = await ctx.app.request('/v1/health', { headers: { origin: ORIGIN } })
    expect(ok.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    const bad = await ctx.app.request('/v1/health', { headers: { origin: 'https://evil.example' } })
    expect(bad.headers.get('access-control-allow-origin')).toBeNull()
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
      sessions: ctx.sessions,
      users: new Map(),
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
      sessions: ctx.sessions,
      users: new Map(),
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

describe('api: billing', () => {
  it('publishes the approved catalog without a card-required trial', async () => {
    const res = await ctx.app.request('/v1/pricing')
    expect(res.status).toBe(200)
    const catalog = (await res.json()) as {
      trialDays: number
      cardRequiredForTrial: boolean
      plans: Array<{ id: string; monthlyMinor: number | null; recommended: boolean }>
      providerConfigured: boolean
    }
    expect(catalog.trialDays).toBe(7)
    expect(catalog.cardRequiredForTrial).toBe(false)
    expect(catalog.providerConfigured).toBe(false)
    expect(catalog.plans.find((p) => p.id === 'business')).toMatchObject({
      monthlyMinor: 699_000,
      recommended: true,
    })
    expect(catalog.plans.find((p) => p.id === 'enterprise')?.monthlyMinor).toBeNull()
  })

  it('shows demo billing as exempt and refuses fake checkout', async () => {
    const account = await (await get(`/workspaces/${DEMO_WORKSPACE_ID}/billing`)).json()
    expect(account).toMatchObject({ exempt: true, invoices: [] })
    const checkout = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/billing/checkout`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'subscribe', planId: 'business', interval: 'year' }),
    })
    expect(checkout.status).toBe(409)
    const body = (await checkout.json()) as { error: { messageKey: string } }
    expect(body.error.messageKey).toBe('billing.demoExempt')
  })

  it('does not let another workspace read billing', async () => {
    expect((await get('/workspaces/ws_other/billing')).status).toBe(404)
  })
})
