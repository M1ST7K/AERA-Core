import type { MaxAccount } from '@aera/db'
import { MemoryMaxStore } from '@aera/db'
import { acceptedDelivery } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { startMaxDataAlertScheduler } from './max-notifications'

afterEach(() => vi.useRealTimers())

describe('MAX recurring data warnings', () => {
  it('sends only current real problems at the recipient cadence', async () => {
    const api = await bootstrapDemoApi()
    const repo = await api.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const at = '2026-11-16T09:00:00.000Z'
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
      at,
    )
    const store = new MemoryMaxStore()
    const account: MaxAccount = {
      maxUserId: '9001',
      chatId: '7001',
      workspaceId: DEMO_WORKSPACE_ID,
      userId: DEMO_USER_ID,
      username: null,
      firstName: 'Owner',
      lastName: null,
      language: 'ru',
      notificationsEnabled: true,
      digestEnabled: true,
      criticalAlertsEnabled: true,
      dataAlertIntervalMinutes: 30,
      lastDataAlertAt: null,
      lastAlertFingerprint: null,
      lastDigestDate: null,
      linkedAt: at,
      lastSeenAt: at,
      stoppedAt: null,
    }
    await store.linkAccount(account)
    let clock = new Date(at)
    const sent: string[] = []
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] })
    const stop = startMaxDataAlertScheduler({
      tenantStore: api.runtime.store,
      maxStore: store,
      isUserActive: (id) => api.auth.isUserActive(id),
      send: async (_chat, message) => {
        sent.push(message)
        return acceptedDelivery('msg-' + sent.length)
      },
      now: () => clock,
      initialDelayMs: 100,
      intervalMs: 10 * 60_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(100)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatch(/данн|подключен|ошиб/i)
      clock = new Date(Date.parse(at) + 10 * 60_000)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(sent).toHaveLength(1)
      clock = new Date(Date.parse(at) + 20 * 60_000)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(sent).toHaveLength(1)
      clock = new Date(Date.parse(at) + 30 * 60_000)
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(sent).toHaveLength(2)
      expect((await store.getAccount('9001'))?.lastDataAlertAt).toBe(clock.toISOString())
      await repo.clearDataQualityIssues(() => true)
    } finally {
      stop()
    }
  }, 30_000)
})
