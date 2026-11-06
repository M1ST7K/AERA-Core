import type { AnalyticsViewDto, ReportSubscriptionDto } from '@aera/contracts'
import { emptyAnalyticsViewState, parseReportSubscriptionInput } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { createReportSweep, type ReportDeps } from './report-subscriptions'
import type { TelegramRuntimeConfig } from './telegram'

const telegram: TelegramRuntimeConfig = {
  botToken: '123456:REPORT_EMAIL_TEST',
  publicBaseUrl: 'https://aera.example',
  webhookSecret: 'report-email-secret-123456',
  adminUserIds: [],
  updateMode: 'webhook',
}

let clock: Date
let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>

const now = () => clock
const at = (iso: string) => {
  clock = new Date(iso)
}

async function token() {
  return (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
}

async function api(method: string, path: string, body?: unknown) {
  return ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${await token()}`,
      'idempotency-key': `idem_${Math.random().toString(36).slice(2, 12)}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

/** Creating a Telegram subscription needs a linked account; the test then switches it to e-mail. */
async function linkTelegram() {
  await ctx.telegramStore!.upsertAccount({
    telegramUserId: '9001',
    workspaceId: DEMO_WORKSPACE_ID,
    userId: DEMO_USER_ID,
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

async function createSubscription() {
  await linkTelegram()
  const viewResponse = await api('POST', '/analytics/views', {
    name: 'Сводка недели',
    visibility: 'shared',
    isDefault: false,
    state: emptyAnalyticsViewState(7),
  })
  expect(viewResponse.status).toBe(201)
  const view = (await viewResponse.json()) as AnalyticsViewDto

  const response = await api('POST', '/report-subscriptions', {
    name: 'Утренний отчёт',
    sliceType: 'analytics_view',
    sliceId: view.id,
    frequency: 'daily',
    localTime: '09:00',
    timezone: 'Europe/Moscow',
    deliveryChannel: 'telegram',
    recipientUserId: DEMO_USER_ID,
  })
  expect(response.status).toBe(201)
  return (await response.json()) as ReportSubscriptionDto
}

function deps(email: NonNullable<ReportDeps['email']>): ReportDeps {
  return {
    store: ctx.reports.store,
    tenants: ctx.runtime.store,
    now,
    email,
  }
}

beforeEach(async () => {
  at('2026-10-26T05:00:00.000Z')
  ctx = await bootstrapDemoApi({ telegram, now })
})

describe('regular reports: email delivery', () => {
  it('accepts email in the subscription domain input', () => {
    const parsed = parseReportSubscriptionInput(
      {
        name: 'Почтовый отчёт',
        sliceType: 'analytics_view',
        sliceId: 'view_1',
        frequency: 'daily',
        localTime: '09:00',
        timezone: 'Europe/Moscow',
        weekday: null,
        dayOfMonth: null,
        deliveryChannel: 'email',
        recipientUserId: 'user_1',
        enabled: true,
      },
      null,
    )
    expect(parsed).toMatchObject({ input: { deliveryChannel: 'email' } })
  })

  it('sends to the confirmed account email as plain text with sources', async () => {
    const sub = await createSubscription()
    await ctx.reports.store.patch(DEMO_WORKSPACE_ID, sub.id, {
      deliveryChannel: 'email',
    } as never)

    const sent: Array<{
      workspaceId: string
      from: string
      to: string
      subject: string
      text: string
    }> = []
    const email: NonNullable<ReportDeps['email']> = {
      users: {
        getUser: async () => ({
          email: 'owner@aera.invalid',
          emailVerifiedAt: '2026-01-01T00:00:00.000Z',
          disabledAt: null,
        }),
      },
      from: 'AERA <reports@aera-platform.ru>',
      mail: async (message) => {
        sent.push(message)
        return { acceptanceId: 'smtp-1' }
      },
    }

    at('2026-10-26T06:01:00.000Z')
    expect(await createReportSweep(deps(email))()).toMatchObject({ scheduled: 1, sent: 1 })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      workspaceId: DEMO_WORKSPACE_ID,
      to: 'owner@aera.invalid',
      subject: 'AERA — Утренний отчёт',
    })
    expect(sent[0]!.text).toContain('Утренний отчёт')
    expect(sent[0]!.text).toMatch(/Источники: /)
    expect(sent[0]!.text).not.toMatch(/<\/?(?:b|i)>|&lt;|&gt;|&amp;/)
  })

  it('does not send to an unconfirmed or disabled account email', async () => {
    for (const user of [
      { email: 'unconfirmed@aera.invalid', emailVerifiedAt: null, disabledAt: null },
      {
        email: 'disabled@aera.invalid',
        emailVerifiedAt: '2026-01-01T00:00:00.000Z',
        disabledAt: '2026-10-01T00:00:00.000Z',
      },
    ]) {
      at('2026-10-26T05:00:00.000Z')
      ctx = await bootstrapDemoApi({ telegram, now })
      const sub = await createSubscription()
      await ctx.reports.store.patch(DEMO_WORKSPACE_ID, sub.id, {
        deliveryChannel: 'email',
      } as never)
      const sent: unknown[] = []
      at('2026-10-26T06:01:00.000Z')
      await createReportSweep(
        deps({
          users: { getUser: async () => user },
          from: 'AERA <reports@aera-platform.ru>',
          mail: async (message) => {
            sent.push(message)
            return { acceptanceId: 'smtp-never' }
          },
        }),
      )()
      expect(sent).toEqual([])
      expect(await ctx.reports.store.listDeliveries(DEMO_WORKSPACE_ID, sub.id, 10)).toMatchObject([
        { status: 'failed', errorCode: 'RECIPIENT_NOT_LINKED' },
      ])
    }
  })
})
