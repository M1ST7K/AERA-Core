import type { TelegramAccount, TelegramStore } from '@aera/db'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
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
  prepareTenant?: (tenantStore: TenantStore) => Promise<void>,
  requireProductRead: (workspaceId: string) => Promise<void> = async () => undefined,
) {
  const api = await bootstrapDemoApi()
  if (prepareTenant) await prepareTenant(api.runtime.store)
  const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
  const at = nineAm((await repo.getWorkspace()).timezone)
  vi.useFakeTimers({ now: at, toFake: ['setTimeout', 'setInterval', 'Date'] })
  vi.stubGlobal('fetch', fetchImpl)
  const stop = startTelegramNotificationScheduler({
    tenantStore: api.runtime.store,
    telegramStore: { listAccounts: async () => accounts } as unknown as TelegramStore,
    config,
    requireProductRead,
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

  it('does not deliver workspace data to a stale account without active membership', async () => {
    const sent: string[] = []
    const productRead = vi.fn(async () => undefined)
    const s = await run(
      [account({ userId: 'user_removed_from_workspace' })],
      okFetch(sent),
      undefined,
      productRead,
    )
    await s.first()
    s.stop()
    expect(sent).toEqual([])
    expect(productRead).not.toHaveBeenCalled()
  })

  it('does not deliver workspace data after membership is suspended', async () => {
    const sent: string[] = []
    const s = await run([account()], okFetch(sent), async (tenantStore) => {
      await tenantStore.addMembership({
        workspaceId: DEMO_WORKSPACE_ID,
        userId: DEMO_USER_ID,
        role: 'owner',
        status: 'suspended',
      })
    })
    await s.first()
    s.stop()
    expect(sent).toEqual([])
  })

  it('does not deliver workspace data after the linked workspace is suspended', async () => {
    const sent: string[] = []
    const workspaceId = 'ws_telegram_suspended'
    const s = await run([account({ workspaceId })], okFetch(sent), async (tenantStore) => {
      await tenantStore.createWorkspace({
        id: workspaceId,
        name: 'Suspended Telegram workspace',
        status: 'suspended',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
        expectedBusinessSources: 1,
      })
      await tenantStore.addMembership({
        workspaceId,
        userId: DEMO_USER_ID,
        role: 'owner',
        status: 'active',
      })
    })
    await s.first()
    s.stop()
    expect(sent).toEqual([])
  })

  it('stops protected delivery when product-read authority is blocked', async () => {
    const sent: string[] = []
    const productRead = vi.fn(async () => {
      throw new Error('PRODUCT_ACCESS_BLOCKED')
    })
    const s = await run(
      [account({ criticalAlertsEnabled: false })],
      okFetch(sent),
      undefined,
      productRead,
    )
    await s.first()
    s.stop()
    expect(productRead).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(sent).toEqual([])
  })

  it('checks product-read authority before sending protected delivery', async () => {
    const sent: string[] = []
    const sequence: string[] = []
    const productRead = vi.fn(async () => {
      sequence.push('product-read')
    })
    const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      sequence.push('send')
      sent.push(JSON.parse(String(init?.body)).text as string)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch
    const s = await run(
      [account({ criticalAlertsEnabled: false })],
      fetchImpl,
      undefined,
      productRead,
    )
    await s.first()
    s.stop()
    expect(productRead).toHaveBeenCalledWith(DEMO_WORKSPACE_ID)
    expect(sent.length).toBeGreaterThan(0)
    expect(sequence.indexOf('product-read')).toBeLessThan(sequence.indexOf('send'))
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
