import type { TelegramAccount, TelegramStore } from '@aera/db'
import {
  OVERVIEW_WIDGET_INSTANCE_IDS,
  OVERVIEW_WIDGET_LAYOUT_CONTRACTS,
  type WorkspaceMembershipInput,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import type { MetricKey } from '@aera/metrics'
import { selectHomeKpis } from '@aera/semantic-layer'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { splitFingerprint, startTelegramNotificationScheduler } from './telegram-notifications'
import { metricLabel } from './telegram-text'

const config = {
  botToken: '123:TEST',
  publicBaseUrl: 'https://aera.example',
  webhookSecret: 'secret',
  adminUserIds: [],
}

function account(patch: Partial<TelegramAccount> = {}): TelegramAccount {
  return {
    telegramUserId: '42',
    workspaceId: DEMO_WORKSPACE_ID,
    userId: DEMO_USER_ID,
    username: null,
    firstName: 'Owner',
    lastName: null,
    isPlatformAdmin: false,
    linkedAt: '2026-10-01T00:00:00.000Z',
    lastSeenAt: '2026-10-01T00:00:00.000Z',
    notificationsEnabled: true,
    digestEnabled: true,
    criticalAlertsEnabled: true,
    language: 'ru',
    ...patch,
  }
}

/** A moment when the given time zone shows 09:xx. */
function nineAm(timeZone: string): Date {
  const base = Date.UTC(2026, 9, 8, 0, 30)
  for (let h = 0; h < 24; h += 1) {
    const at = new Date(base + h * 3_600_000)
    const hour = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(at)
    if (Number(hour) === 9) return at
  }
  throw new Error('no 9am')
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function run(
  accounts: TelegramAccount[],
  fetchImpl: typeof fetch,
  extraMemberships: WorkspaceMembershipInput[] = [],
  prepare?: (repo: WorkspaceRepository) => Promise<void>,
  intervalMs = 60_000,
) {
  const api = await bootstrapDemoApi()
  for (const membership of extraMemberships) {
    // Integration fixture must include a real active AERA identity. Membership alone
    // no longer authorizes Telegram deliveries; the absence of a user is deny-by-default.
    await api.auth.store.ensureUser({
      id: membership.userId,
      email: `${membership.userId}@example.com`,
      displayName: membership.userId,
      createdAt: '2026-10-01T00:00:00.000Z',
      emailVerifiedAt: '2026-10-01T00:00:00.000Z',
      disabledAt: null,
    })
    await api.runtime.store.addMembership(membership)
  }
  const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
  await prepare?.(repo)
  const at = nineAm((await repo.getWorkspace()).timezone)
  vi.useFakeTimers({ now: at, toFake: ['setTimeout', 'setInterval', 'Date'] })
  vi.stubGlobal('fetch', fetchImpl)
  const stop = startTelegramNotificationScheduler({
    tenantStore: api.runtime.store,
    telegramStore: { listAccounts: async () => accounts } as unknown as TelegramStore,
    isUserActive: (userId) => api.auth.isUserActive(userId),
    config,
    now: () => new Date(),
    intervalMs,
  })
  return {
    sweep: async () => {
      await vi.advanceTimersByTimeAsync(intervalMs)
    },
    first: () => vi.advanceTimersByTimeAsync(15_000),
    stop,
    auth: api.auth,
  }
}

const CYRILLIC = /[а-яё]/i

const okFetch = (sent: string[]) =>
  vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    sent.push(JSON.parse(String(init?.body)).text as string)
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as unknown as typeof fetch

describe('telegram notification scheduler', () => {
  it('sends one digest per day with readable text and no repeats', async () => {
    const sent: string[] = []
    const s = await run([account({ criticalAlertsEnabled: false })], okFetch(sent))
    await s.first()
    await s.sweep()
    await s.sweep()
    s.stop()
    const digests = sent.filter((t) => t.includes('<b>Сводка ·'))
    expect(digests).toHaveLength(1)
    expect(digests[0]).toContain('<b>Главное</b>')
    expect(digests[0]).not.toMatch(/insight\.[a-zA-Z]|\b(healthy|action_required)\b/)
  })

  it('repeats current data errors only after the selected 30-minute cooldown', async () => {
    const sent: string[] = []
    const s = await run(
      [account({ digestEnabled: false, dataAlertIntervalMinutes: 30 })],
      okFetch(sent),
      [],
      async (repo) => {
        await repo.upsertDataQualityIssue(
          {
            section: 'sync_failures',
            code: 'SYNC_FAILED',
            severity: 'high',
            affectedMetrics: [],
            messageKey: 'dataQuality.sync',
            messageParams: {},
            recommendedActionKey: 'dataQuality.reconnect',
          },
          '2026-10-08T00:00:00Z',
        )
      },
      10 * 60_000,
    )
    const countData = () => sent.filter((message) => message.includes('Проблем') && message.includes('данн')).length
    try {
      await s.first()
      expect(countData()).toBe(1)
      await s.sweep()
      await s.sweep()
      expect(countData()).toBe(1)
      await s.sweep()
      expect(countData()).toBe(2)
    } finally {
      s.stop()
    }
  }, 30_000)

  it('does not analyse workspaces when nothing can be sent', async () => {
    const sent: string[] = []
    const s = await run(
      [account({ criticalAlertsEnabled: false, digestEnabled: false })],
      okFetch(sent),
    )
    await s.first()
    s.stop()
    expect(sent).toEqual([])
  })

  it('does not deliver digest or alerts after the AERA account is disabled', async () => {
    const sent: string[] = []
    const s = await run([account()], okFetch(sent))
    await s.auth.disableUser(DEMO_USER_ID)
    await s.first()
    await s.sweep()
    s.stop()
    expect(sent).toEqual([])
  })

  it('does not send workspace data to a suspended member', async () => {
    const sent: string[] = []
    const suspendedUserId = 'usr_suspended_telegram'
    const s = await run([account({ userId: suspendedUserId })], okFetch(sent), [
      {
        workspaceId: DEMO_WORKSPACE_ID,
        userId: suspendedUserId,
        role: 'member',
        status: 'suspended',
      },
    ])
    await s.first()
    await s.sweep()
    s.stop()
    expect(sent).toEqual([])
  })

  it('repeats no alert when a later message fails to send', async () => {
    const sent: string[] = []
    let calls = 0
    const flaky = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      calls += 1
      const text = JSON.parse(String(init?.body)).text as string
      if (calls === 2) return new Response(JSON.stringify({ ok: false }), { status: 429 })
      sent.push(text)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch
    const s = await run([account({ digestEnabled: false })], flaky)
    await s.first()
    await s.sweep()
    await s.sweep()
    s.stop()
    // Every distinct alert text is delivered at most once.
    expect(new Set(sent).size).toBe(sent.length)
  })
})

describe('alert fingerprint', () => {
  it('keeps what was sent for another workspace while this one is current', () => {
    const stored = 'ws_a#ai-quota:ws_a:p:near|ws_b#issue:1|legacy:key'
    expect(splitFingerprint(stored, 'ws_a')).toEqual({
      mine: new Set(['ai-quota:ws_a:p:near', 'legacy:key']),
      others: ['ws_b#issue:1'],
    })
    // Back from B to A: A's warning is still known, so it is not sent again.
    expect(splitFingerprint(stored, 'ws_b').others).toEqual(['ws_a#ai-quota:ws_a:p:near'])
    expect(splitFingerprint(null, 'ws_a')).toEqual({ mine: new Set(), others: [] })
  })
})

describe('telegram notification language', () => {
  it('sends the digest and alerts in the account language', async () => {
    const bodies: Array<{ text: string; reply_markup: { inline_keyboard: { text: string }[][] } }> =
      []
    const capture = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch
    const s = await run([account({ language: 'en' })], capture)
    await s.first()
    s.stop()
    const api = await bootstrapDemoApi()
    const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const names = [
      (await repo.getWorkspace()).name,
      ...(await repo.listConnections()).map((c) => c.displayName),
    ]
    const strip = (text: string) =>
      names.reduce((out, name) => out.replaceAll(name, ''), text).replace(/«[^»]*»|“[^”]*”/g, '')
    const digest = bodies.find((b) => b.text.includes('<b>Summary ·'))
    expect(digest).toBeDefined()
    expect(digest!.text).toContain('<b>Key changes</b>')
    expect(digest!.text).toContain('Last 7 days compared with the previous 7 days')
    for (const body of bodies) {
      expect(body.reply_markup.inline_keyboard[0]![0]!.text).toBe('View in AERA')
      expect(body.text).not.toMatch(/insight\.[a-zA-Z]|\b(healthy|action_required)\b/)
      expect(strip(body.text)).not.toMatch(CYRILLIC)
    }
  }, 30_000)

  it('keeps Russian for Russian accounts', async () => {
    const sent: string[] = []
    const s = await run([account({ criticalAlertsEnabled: false, language: 'ru' })], okFetch(sent))
    await s.first()
    s.stop()
    expect(sent.some((t) => t.includes('<b>Сводка ·'))).toBe(true)
    expect(sent.some((t) => t.includes('Summary'))).toBe(false)
  }, 30_000)
})

describe('telegram digest KPIs', () => {
  const numbers = (text: string) =>
    text.split('<b>Показатели</b>\n')[1]!.split('\n\n')[0]!.split('\n')

  it('uses the pinned KPIs of each linked user and auto for a user without a choice', async () => {
    const pinnedUser = 'user_tg_pinned'
    const pinned = ['customers', 'repeat_customer_rate', 'completed_outcomes'] as const
    const sent: Array<{ chat: string; text: string }> = []
    const capture = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as { chat_id: string | number; text: string }
      sent.push({ chat: String(body.chat_id), text: body.text })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch
    let auto: MetricKey[] = []
    const strip = OVERVIEW_WIDGET_LAYOUT_CONTRACTS.kpi_strip
    const s = await run(
      [
        account({ criticalAlertsEnabled: false }),
        account({ criticalAlertsEnabled: false, telegramUserId: '43', userId: pinnedUser }),
      ],
      capture,
      [{ workspaceId: DEMO_WORKSPACE_ID, userId: pinnedUser, role: 'member' }],
      async (repo) => {
        auto = selectHomeKpis(await repo.listConnections())
        await repo.saveDashboardLayout(pinnedUser, {
          dashboardId: 'overview',
          schemaVersion: 1,
          updatedAt: null,
          widgets: [
            {
              id: OVERVIEW_WIDGET_INSTANCE_IDS.kpi_strip,
              type: 'kpi_strip',
              x: 0,
              y: 0,
              w: strip.defaultW,
              h: strip.defaultH,
              visible: true,
              config: { metricKeys: [...pinned] },
              widgetVersion: strip.version,
            },
          ],
        })
      },
    )
    await s.first()
    s.stop()
    const digestFor = (chat: string) =>
      sent.find((m) => m.chat === chat && m.text.includes('<b>Сводка ·'))!.text
    const pinnedLines = numbers(digestFor('43'))
    pinned.forEach((key, index) => expect(pinnedLines[index]).toContain(metricLabel(key)))
    const autoLines = numbers(digestFor('42'))
    auto.forEach((key, index) => expect(autoLines[index]).toContain(metricLabel(key)))
  }, 30_000)
})
