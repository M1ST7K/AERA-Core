import type { TelegramAccount, TelegramStore } from '@aera/db'
import { DEFAULT_STALE_DEAL_POLICY, type StaleDeal } from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { localHour, staleDealAlertText, staleDealDelivery } from './stale-deal-alerts'
import { startTelegramNotificationScheduler } from './telegram-notifications'

const deal = (patch: Partial<StaleDeal> = {}): StaleDeal => ({
  recordId: 'r1',
  connectionId: 'c1',
  source: { providerEntityType: 'lead', providerEntityId: '1' },
  label: 'ООО <Ромашка>',
  pipelineId: 'p1',
  stageId: 's1',
  pipelineName: null,
  stageName: 'Переговоры',
  stageEnteredAt: '2026-10-10T00:00:00.000Z',
  evidence: 'provider',
  idleDays: 20,
  thresholdDays: 14,
  ownerId: null,
  expectedValueMinor: 1_500_000,
  currency: 'RUB',
  missingFields: ['price'],
  ...patch,
})

describe('stale deal alert text', () => {
  it('escapes deal names for Telegram HTML and keeps MAX plain', () => {
    const html = staleDealAlertText('Компания', [deal()], 'ru', true)
    expect(html).toContain('ООО &lt;Ромашка&gt;')
    expect(html).toContain('20 дн. (норма 14)')
    expect(html).toContain('не заполнено: price')
    expect(staleDealAlertText('Компания', [deal()], 'ru', false)).toContain('ООО <Ромашка>')
  })

  it('marks observed entry times as a lower bound and never prints an unknown amount', () => {
    const text = staleDealAlertText(
      'X',
      [deal({ evidence: 'observed', expectedValueMinor: null })],
      'en',
      false,
    )
    expect(text).toContain('(at least)')
    expect(text).not.toMatch(/₽|RUB|\b0\b/)
  })
})

describe('stale deal delivery', () => {
  const repo = (policy: unknown) =>
    ({
      getStaleDealPolicy: async () => policy,
      listRecords: async () => [],
      listConnections: async () => [],
      getMapping: async () => undefined,
    }) as unknown as WorkspaceRepository
  const workspace = { id: 'w', name: 'W', timezone: 'Europe/Moscow' } as never
  const noon = new Date('2026-11-05T09:00:00Z') // 12:00 in Moscow
  const night = new Date('2026-11-05T20:00:00Z') // 23:00 in Moscow

  it('is opt-in: no saved policy or not a recipient means nothing is sent', async () => {
    const base = { workspace, userId: 'rop', role: 'admin' as const, at: noon }
    expect(await staleDealDelivery({ ...base, repo: repo(undefined) })).toEqual({
      keys: [],
      deals: [],
      hold: false,
    })
    const stored = {
      policy: { ...DEFAULT_STALE_DEAL_POLICY, recipients: ['someone_else'] },
      updatedBy: 'o',
      updatedAt: '',
    }
    expect((await staleDealDelivery({ ...base, repo: repo(stored) })).keys).toEqual([])
  })

  it('holds inside quiet hours in the workspace time zone', async () => {
    const stored = {
      policy: { ...DEFAULT_STALE_DEAL_POLICY, recipients: ['rop'] },
      updatedBy: 'o',
      updatedAt: '',
    }
    const base = { workspace, userId: 'rop', role: 'admin' as const, repo: repo(stored) }
    expect(localHour(night, 'Europe/Moscow')).toBe(23)
    expect((await staleDealDelivery({ ...base, at: night })).hold).toBe(true)
    expect((await staleDealDelivery({ ...base, at: noon })).hold).toBe(false)
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('telegram engine with held and delivered extra alerts', () => {
  it('does not send a held alert or forget its keys, then sends once and records a receipt', async () => {
    const api = await bootstrapDemoApi()
    const at = new Date('2026-11-05T09:00:00Z')
    vi.useFakeTimers({ now: at, toFake: ['setTimeout', 'setInterval', 'Date'] })
    const sent: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
        sent.push(JSON.parse(String(init?.body)).text as string)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }),
    )
    let hold = true
    const receipts: number[] = []
    const seenUsers: string[] = []
    const account: TelegramAccount = {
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
      digestEnabled: false,
      criticalAlertsEnabled: true,
      language: 'ru',
    }
    const stop = startTelegramNotificationScheduler({
      tenantStore: api.runtime.store,
      telegramStore: { listAccounts: async () => [account] } as unknown as TelegramStore,
      config: {
        botToken: '1:T',
        publicBaseUrl: 'https://aera.example',
        webhookSecret: 's',
        adminUserIds: [],
      },
      now: () => at,
      intervalMs: 60_000,
      extraAlerts: async (input) => {
        seenUsers.push(input.userId)
        return [
          {
            keys: ['stale:r1:s1'],
            hold,
            compose: () => 'STALE-ALERT',
            onDelivered: async (fresh) => {
              receipts.push(fresh.size)
            },
          },
        ]
      },
    })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(sent.filter((text) => text === 'STALE-ALERT')).toHaveLength(0)
    hold = false
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.advanceTimersByTimeAsync(60_000)
    stop()
    expect(sent.filter((text) => text === 'STALE-ALERT')).toHaveLength(1)
    expect(receipts).toEqual([1])
    expect(seenUsers[0]).toBe(DEMO_USER_ID)
  })
})
