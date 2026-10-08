import type { TelegramAccount, TelegramStore } from '@aera/db'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { startTelegramNotificationScheduler } from './telegram-notifications'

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
    userId: 'u1',
    username: null,
    firstName: 'Owner',
    lastName: null,
    isPlatformAdmin: false,
    linkedAt: '2026-10-01T00:00:00.000Z',
    lastSeenAt: '2026-10-01T00:00:00.000Z',
    notificationsEnabled: true,
    digestEnabled: true,
    criticalAlertsEnabled: true,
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

async function run(accounts: TelegramAccount[], fetchImpl: typeof fetch) {
  const api = await bootstrapDemoApi()
  const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
  const at = nineAm((await repo.getWorkspace()).timezone)
  vi.useFakeTimers({ now: at, toFake: ['setTimeout', 'setInterval', 'Date'] })
  vi.stubGlobal('fetch', fetchImpl)
  const stop = startTelegramNotificationScheduler({
    tenantStore: api.runtime.store,
    telegramStore: { listAccounts: async () => accounts } as unknown as TelegramStore,
    config,
    now: () => at,
    intervalMs: 60_000,
  })
  return {
    sweep: async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    },
    first: () => vi.advanceTimersByTimeAsync(15_000),
    stop,
  }
}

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
    const digests = sent.filter((t) => t.includes('Утренняя сводка'))
    expect(digests).toHaveLength(1)
    expect(digests[0]).toContain('<b>Главное</b>')
    expect(digests[0]).not.toMatch(/insight\.[a-zA-Z]|\b(healthy|action_required)\b/)
  })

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
