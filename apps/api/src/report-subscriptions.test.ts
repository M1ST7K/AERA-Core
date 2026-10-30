import type {
  AnalyticsViewDto,
  ApiErrorDto,
  ReportSlicesDto,
  ReportSubscriptionDetailDto,
  ReportSubscriptionDto,
  ReportSubscriptionsDto,
} from '@aera/contracts'
import { acceptedDelivery, emptyAnalyticsViewState } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import type { TelegramRuntimeConfig } from './telegram'
import {
  createReportSweep,
  type ReportDeps,
  type TelegramReportSender,
  type TelegramSendResult,
} from './report-subscriptions'

const config: TelegramRuntimeConfig = {
  botToken: '123456:REPORTS_TEST',
  publicBaseUrl: 'https://aera.example',
  webhookSecret: 'reports-secret-123456',
  adminUserIds: [],
  updateMode: 'webhook',
}

const MEMBER = 'user_report_member'
const base = `/workspaces/${DEMO_WORKSPACE_ID}`

let clock: Date
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let outbox: Array<{ chatId: string; text: string }>
let replies: TelegramSendResult[]

const sender: TelegramReportSender = async (message) => {
  const reply = replies.shift() ?? { ok: true, messageId: String(outbox.length + 1) }
  if (reply.ok) outbox.push(message)
  return reply
}

const at = (iso: string) => {
  clock = new Date(iso)
}

async function token(userId: string) {
  return (await ctx.auth.issueSession(userId, 'test')).accessToken
}

async function call(userId: string, method: string, path: string, body?: unknown) {
  return ctx.app.request(`/v1${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await token(userId)}`,
      'idempotency-key': `idem_${Math.random().toString(36).slice(2, 12)}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

async function link(userId: string, telegramUserId: string) {
  await ctx.telegramStore!.upsertAccount({
    telegramUserId,
    workspaceId: DEMO_WORKSPACE_ID,
    userId,
    username: null,
    firstName: null,
    lastName: null,
    isPlatformAdmin: false,
    lastSeenAt: clock.toISOString(),
    notificationsEnabled: true,
    digestEnabled: true,
    criticalAlertsEnabled: true,
    language: 'ru',
  })
}

async function createView(name = 'Сводка недели', visibility = 'shared') {
  const res = await call(DEMO_USER_ID, 'POST', '/analytics/views', {
    name,
    visibility,
    isDefault: false,
    state: emptyAnalyticsViewState(7),
  })
  expect(res.status).toBe(201)
  return (await res.json()) as AnalyticsViewDto
}

const daily = (sliceId: string, extra: Record<string, unknown> = {}) => ({
  name: 'Утренний отчёт',
  sliceType: 'analytics_view',
  sliceId,
  frequency: 'daily',
  localTime: '09:00',
  timezone: 'Europe/Moscow',
  deliveryChannel: 'telegram',
  recipientUserId: DEMO_USER_ID,
  ...extra,
})

async function subscribe(userId: string, body: unknown) {
  const res = await call(userId, 'POST', '/report-subscriptions', body)
  expect(res.status).toBe(201)
  return (await res.json()) as ReportSubscriptionDto
}

async function errorCode(res: Response) {
  return ((await res.json()) as ApiErrorDto).error.code
}

function deps(
  extra: Partial<ReportDeps> & { leaseOwner?: string } = {},
): ReportDeps & { leaseOwner?: string } {
  return {
    store: ctx.reports.store,
    tenants: ctx.runtime.store,
    now: () => clock,
    telegram: { accounts: ctx.telegramStore!, send: sender },
    ...extra,
  }
}

beforeEach(async () => {
  outbox = []
  replies = []
  at('2026-10-26T05:00:00.000Z')
  ctx = await bootstrapDemoApi({ telegram: config, reportSender: sender, now: () => clock })
  await ctx.runtime.store.addMembership({
    workspaceId: DEMO_WORKSPACE_ID,
    userId: MEMBER,
    role: 'member',
  })
  await link(DEMO_USER_ID, '9001')
})

describe('report subscriptions: API', () => {
  it('creates a subscription on a saved view and lists it with its next slot and slice', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    expect(sub.status).toBe('active')
    expect(sub.nextRunAt).toBe('2026-10-26T06:00:00.000Z')
    expect(sub.sliceName).toBe(view.name)
    expect(sub.recipientReady).toBe(true)
    expect(sub).not.toHaveProperty('workspaceId')
    const list = (await (
      await call(DEMO_USER_ID, 'GET', '/report-subscriptions')
    ).json()) as ReportSubscriptionsDto
    expect(list.items.map((i) => i.id)).toEqual([sub.id])
    expect(list.channels).toEqual([
      { channel: 'telegram', available: true },
      { channel: 'max', available: false },
      { channel: 'email', available: false },
    ])
    expect(list.limits.perWorkspace).toBe(20)
    const slices = (await (
      await call(DEMO_USER_ID, 'GET', '/report-slices')
    ).json()) as ReportSlicesDto
    expect(slices.items).toContainEqual({
      sliceType: 'analytics_view',
      sliceId: view.id,
      name: view.name,
      supported: true,
    })
    const audit = await (await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    expect(audit.some((e) => e.action === 'report_subscription_created')).toBe(true)
  })

  it('accepts only a linked recipient who is a member, never a raw chat id', async () => {
    const view = await createView()
    const notLinked = await call(MEMBER, 'POST', '/report-subscriptions', {
      ...daily(view.id),
      recipientUserId: MEMBER,
    })
    expect(notLinked.status).toBe(422)
    expect(await errorCode(notLinked)).toBe('RECIPIENT_NOT_LINKED')
    const foreign = await call(MEMBER, 'POST', '/report-subscriptions', daily(view.id))
    expect(foreign.status).toBe(403)
    const outsider = await call(DEMO_USER_ID, 'POST', '/report-subscriptions', {
      ...daily(view.id),
      recipientUserId: 'user_not_in_workspace',
    })
    expect(outsider.status).toBe(422)
    expect(await errorCode(outsider)).toBe('RECIPIENT_NOT_MEMBER')
    const rawChat = await call(DEMO_USER_ID, 'POST', '/report-subscriptions', {
      ...daily(view.id),
      chatId: '123',
      deliveryChannel: 'email',
    })
    expect(rawChat.status).toBe(400)
    const missing = await call(DEMO_USER_ID, 'POST', '/report-subscriptions', daily('view_gone'))
    expect(missing.status).toBe(404)
    expect(await errorCode(missing)).toBe('SLICE_DELETED')
    const personal = await createView('Личный', 'personal')
    await link(MEMBER, '9002')
    const forbidden = await call(MEMBER, 'POST', '/report-subscriptions', {
      ...daily(personal.id),
      recipientUserId: MEMBER,
    })
    expect(forbidden.status).toBe(404)
    expect(await errorCode(forbidden)).toBe('SLICE_FORBIDDEN')
  })

  it('enforces the per-owner limit', async () => {
    const view = await createView()
    for (let i = 0; i < 10; i += 1) await subscribe(DEMO_USER_ID, daily(view.id))
    const over = await call(DEMO_USER_ID, 'POST', '/report-subscriptions', daily(view.id))
    expect(over.status).toBe(409)
    expect(await errorCode(over)).toBe('REPORT_SUBSCRIPTION_LIMIT')
  })

  it('hides a subscription from a member who neither owns nor receives it', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    const res = await call(MEMBER, 'GET', `/report-subscriptions/${sub.id}`)
    expect(res.status).toBe(404)
    const list = (await (
      await call(MEMBER, 'GET', '/report-subscriptions')
    ).json()) as ReportSubscriptionsDto
    expect(list.items).toEqual([])
    expect((await call(MEMBER, 'DELETE', `/report-subscriptions/${sub.id}`)).status).toBe(404)
  })

  it('recomputes the next slot when the timezone changes', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    const res = await call(DEMO_USER_ID, 'PATCH', `/report-subscriptions/${sub.id}`, {
      timezone: 'Asia/Vladivostok',
    })
    expect(res.status).toBe(200)
    const updated = (await res.json()) as ReportSubscriptionDto
    expect(updated.nextRunAt).toBe('2026-10-26T23:00:00.000Z')
    expect(updated.timezone).toBe('Asia/Vladivostok')
  })

  it('deletes with an audit entry and cascades its deliveries', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    at('2026-10-26T06:01:00.000Z')
    await ctx.reports.sweep()
    expect((await call(DEMO_USER_ID, 'DELETE', `/report-subscriptions/${sub.id}`)).status).toBe(204)
    expect(await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)).toEqual([])
    const audit = await (await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)).listAudit()
    expect(audit.some((e) => e.action === 'report_subscription_deleted')).toBe(true)
  })
})

describe('report subscriptions: delivery', () => {
  it('sends the same report to MAX and email as plain text, never as tags', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    const maxOut: Array<{ chatId: string; text: string }> = []
    const mailOut: Array<{ to: string; subject: string; text: string; workspaceId: string }> = []
    const channels: Partial<ReportDeps> = {
      max: {
        accounts: {
          getAccountByUserId: async () =>
            ({ chatId: '777', language: 'ru', stoppedAt: null }) as never,
        },
        send: async (message) => {
          maxOut.push(message)
          return acceptedDelivery('mid-1')
        },
      },
      email: {
        users: {
          getUser: async () => ({
            email: 'owner@aera.invalid',
            emailVerifiedAt: '2026-01-01T00:00:00.000Z',
          }),
        },
        send: async (message) => {
          mailOut.push(message)
          return acceptedDelivery('smtp-1')
        },
      },
    }
    await ctx.reports.store.patch(DEMO_WORKSPACE_ID, sub.id, { deliveryChannel: 'max' } as never)
    at('2026-10-26T06:01:00.000Z')
    expect(await createReportSweep(deps(channels))()).toMatchObject({ sent: 1 })
    expect(maxOut[0]!.chatId).toBe('777')
    expect(maxOut[0]!.text).toContain('Утренний отчёт')
    expect(maxOut[0]!.text).not.toMatch(/<\/?[bi]>|&amp;|&lt;/)

    await ctx.reports.store.patch(DEMO_WORKSPACE_ID, sub.id, {
      deliveryChannel: 'email',
    } as never)
    at('2026-10-27T06:01:00.000Z')
    expect(await createReportSweep(deps(channels))()).toMatchObject({ sent: 1 })
    expect(mailOut[0]).toMatchObject({
      to: 'owner@aera.invalid',
      subject: 'Утренний отчёт',
      workspaceId: DEMO_WORKSPACE_ID,
    })
    expect(mailOut[0]!.text).not.toMatch(/<\/?[bi]>/)
  })

  it('sends no email report to an address nobody confirmed', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    await ctx.reports.store.patch(DEMO_WORKSPACE_ID, sub.id, {
      deliveryChannel: 'email',
    } as never)
    const sent: unknown[] = []
    at('2026-10-26T06:01:00.000Z')
    await createReportSweep(
      deps({
        email: {
          users: { getUser: async () => ({ email: 'x@aera.invalid', emailVerifiedAt: null }) },
          send: async (message) => {
            sent.push(message)
            return acceptedDelivery('smtp-1')
          },
        },
      }),
    )()
    expect(sent).toEqual([])
    expect(await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)).toMatchObject([
      { status: 'failed', errorCode: 'RECIPIENT_NOT_LINKED' },
    ])
  })

  it('sends the slot once with period, comparison, freshness and sources', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    at('2026-10-26T06:01:00.000Z')
    const first = await ctx.reports.sweep()
    expect(first).toMatchObject({ scheduled: 1, sent: 1 })
    expect(outbox).toHaveLength(1)
    const text = outbox[0]!.text
    expect(outbox[0]!.chatId).toBe('9001')
    expect(text).toContain('Утренний отчёт')
    expect(text).toContain(view.name)
    expect(text).toContain('Период: 19.10.2026, 09:00 – 26.10.2026, 09:00 (Europe/Moscow)')
    expect(text).toContain('Сравнение: 12.10.2026, 09:00 – 19.10.2026, 09:00')
    expect(text).toMatch(/Источники: /)
    expect(text).toMatch(/Данные обновлены|Свежесть данных неизвестна/)
    expect(text.length).toBeLessThanOrEqual(3500)
    expect(await createReportSweep(deps())()).toMatchObject({ scheduled: 0, sent: 0 })
    expect(await ctx.reports.sweep()).toMatchObject({ scheduled: 0, sent: 0 })
    expect(outbox).toHaveLength(1)
    const detail = (await (
      await call(DEMO_USER_ID, 'GET', `/report-subscriptions/${sub.id}`)
    ).json()) as ReportSubscriptionDetailDto
    expect(detail.nextRunAt).toBe('2026-10-27T06:00:00.000Z')
    expect(detail.lastScheduledSlot).toBe('2026-10-26T06:00:00.000Z')
    expect(detail.lastSuccessfulDeliveryAt).toBe('2026-10-26T06:01:00.000Z')
    expect(detail.deliveries).toMatchObject([{ status: 'sent', attempts: 1, errorCode: null }])
  })

  it('shows an unknown number as «—», never as 0', async () => {
    const view = await createView()
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const stored = (await repo.getAnalyticsView(view.id))!
    await repo.replaceAnalyticsView(
      { ...stored, state: { ...stored.state, teamId: 'team_missing' } },
      stored.version,
    )
    await subscribe(DEMO_USER_ID, daily(view.id))
    at('2026-10-26T06:01:00.000Z')
    await ctx.reports.sweep()
    const text = outbox[0]!.text
    expect(text).toContain('—')
    expect(text).toContain('Ограничения')
    expect(text).not.toMatch(/: <b>0<\/b>/)
  })

  it('runs concurrent workers without sending a slot twice', async () => {
    const view = await createView()
    for (let i = 0; i < 3; i += 1) await subscribe(DEMO_USER_ID, daily(view.id))
    at('2026-10-26T06:01:00.000Z')
    const reports = await Promise.all([
      createReportSweep(deps({ leaseOwner: 'a' }))(),
      createReportSweep(deps({ leaseOwner: 'b' }))(),
      createReportSweep(deps({ leaseOwner: 'c' }))(),
    ])
    expect(reports.reduce((n, r) => n + r.scheduled, 0)).toBe(3)
    expect(reports.reduce((n, r) => n + r.sent, 0)).toBe(3)
    expect(outbox).toHaveLength(3)
  })

  it('sends only the latest missed slot after downtime', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    at('2026-10-29T07:00:00.000Z')
    await ctx.reports.sweep()
    expect(outbox).toHaveLength(1)
    const deliveries = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)
    expect(deliveries.map((d) => d.slot)).toEqual(['2026-10-29T06:00:00.000Z'])
  })

  it('retries a Telegram failure with backoff and succeeds', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    replies = [{ ok: false, kind: 'retryable' }]
    at('2026-10-26T06:01:00.000Z')
    expect(await ctx.reports.sweep()).toMatchObject({ retried: 1, sent: 0 })
    expect(await ctx.reports.sweep()).toMatchObject({ sent: 0 })
    at('2026-10-26T06:02:30.000Z')
    expect(await ctx.reports.sweep()).toMatchObject({ sent: 1 })
    expect(outbox).toHaveLength(1)
    const [delivery] = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)
    expect(delivery).toMatchObject({ status: 'sent', attempts: 2 })
  })

  it('stops after bounded attempts', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    replies = Array.from({ length: 10 }, () => ({ ok: false, kind: 'retryable' }) as const)
    at('2026-10-26T06:01:00.000Z')
    for (let i = 0; i < 8; i += 1) {
      await ctx.reports.sweep()
      at(new Date(clock.getTime() + 61 * 60_000).toISOString())
    }
    const deliveries = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)
    const first = deliveries.find((d) => d.slot === '2026-10-26T06:00:00.000Z')
    expect(first).toMatchObject({ status: 'failed', attempts: 5, errorCode: 'RETRY_EXHAUSTED' })
    expect(outbox).toHaveLength(0)
  })

  it('never resends a delivery whose outcome is unknown', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    replies = [{ ok: false, kind: 'unknown' }]
    at('2026-10-26T06:01:00.000Z')
    expect(await ctx.reports.sweep()).toMatchObject({ failed: 1 })
    at('2026-10-26T07:00:00.000Z')
    expect(await ctx.reports.sweep()).toMatchObject({ sent: 0 })
    const [delivery] = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)
    expect(delivery).toMatchObject({ status: 'failed', errorCode: 'DELIVERY_OUTCOME_UNKNOWN' })
  })

  it('marks the subscription invalid when its view is deleted and sends no other report', async () => {
    const view = await createView()
    await createView('Другой срез')
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    await repo.deleteAnalyticsView(view.id)
    at('2026-10-26T06:01:00.000Z')
    expect(await ctx.reports.sweep()).toMatchObject({ skipped: 1, sent: 0 })
    expect(outbox).toHaveLength(0)
    const after = (await ctx.reports.store.get(DEMO_WORKSPACE_ID, sub.id))!
    expect(after).toMatchObject({ status: 'invalid', invalidReason: 'SLICE_DELETED' })
    expect(after.nextRunAt).toBeNull()
    at('2026-10-27T06:01:00.000Z')
    await ctx.reports.sweep()
    expect(outbox).toHaveLength(0)
  })

  it('skips a suspended recipient, a disabled user and a frozen workspace', async () => {
    const view = await createView()
    await link(MEMBER, '9002')
    const sub = await subscribe(DEMO_USER_ID, daily(view.id, { recipientUserId: MEMBER }))
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: MEMBER,
      role: 'member',
      status: 'suspended',
    })
    at('2026-10-26T06:01:00.000Z')
    await ctx.reports.sweep()
    let [delivery] = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)
    expect(delivery).toMatchObject({ status: 'skipped', errorCode: 'RECIPIENT_INACTIVE' })
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: MEMBER,
      role: 'member',
      status: 'active',
    })
    at('2026-10-27T06:01:00.000Z')
    await createReportSweep(deps({ isUserActive: async (id) => id !== MEMBER }))()
    ;[delivery] = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 1)
    expect(delivery).toMatchObject({ status: 'skipped', errorCode: 'RECIPIENT_INACTIVE' })
    at('2026-10-28T06:01:00.000Z')
    await createReportSweep(deps({ isFrozen: async () => true }))()
    ;[delivery] = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 1)
    expect(delivery).toMatchObject({ status: 'skipped', errorCode: 'WORKSPACE_FROZEN' })
    expect(outbox).toHaveLength(0)
  })

  it('reports a recipient who unlinked Telegram instead of sending elsewhere', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id))
    await ctx.telegramStore!.unlink('9001')
    at('2026-10-26T06:01:00.000Z')
    await ctx.reports.sweep()
    const [delivery] = await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 1)
    expect(delivery).toMatchObject({ status: 'failed', errorCode: 'RECIPIENT_NOT_LINKED' })
    expect(outbox).toHaveLength(0)
  })

  it('reports a saved metrics dataset and refuses an unsupported one', async () => {
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const dataset = await repo.saveDataset({
      id: 'dst_report',
      name: 'Деньги',
      source: { kind: 'metrics', keys: ['verified_paid_revenue', 'refunded_revenue'] },
      at: clock.toISOString(),
      actorId: DEMO_USER_ID,
    })
    await subscribe(DEMO_USER_ID, daily(dataset.id, { sliceType: 'saved_dataset' }))
    at('2026-10-26T06:01:00.000Z')
    await ctx.reports.sweep()
    expect(outbox[0]!.text).toContain('Деньги')
    expect(outbox[0]!.text).toContain('Период: 25.10.2026, 09:00 – 26.10.2026, 09:00')
  })

  it('reports the size of a saved CRM list without a made-up comparison', async () => {
    const created = await call(DEMO_USER_ID, 'POST', '/records/views', {
      name: 'Открытые сделки',
      object: 'deal',
      visibility: 'shared',
      filters: {},
      sort: '-updatedAt',
      layout: 'board',
      columns: ['name'],
    })
    expect(created.status).toBe(201)
    const viewId = ((await created.json()) as { id: string }).id
    await subscribe(DEMO_USER_ID, daily(viewId, { sliceType: 'native_saved_view' }))
    at('2026-10-26T06:01:00.000Z')
    await ctx.reports.sweep()
    const text = outbox[0]!.text
    expect(text).toContain('Открытые сделки')
    expect(text).toMatch(/Записей в списке: <b>\d+<\/b>/)
    expect(text).toContain('Сравнение с прошлым периодом для списка CRM недоступно.')
  })

  it('does not schedule a disabled subscription', async () => {
    const view = await createView()
    const sub = await subscribe(DEMO_USER_ID, daily(view.id, { enabled: false }))
    expect(sub.nextRunAt).toBeNull()
    at('2026-10-26T06:01:00.000Z')
    expect(await ctx.reports.sweep()).toMatchObject({ workspaces: 0 })
    expect(outbox).toHaveLength(0)
  })
})
