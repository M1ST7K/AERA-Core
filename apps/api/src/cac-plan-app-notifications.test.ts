import { Buffer } from 'node:buffer'
import { MemoryNotificationStore } from '@aera/db'
import type { WorkspaceAnalysis } from '@aera/semantic-layer'
import { describe, expect, it } from 'vitest'
import { NotificationCenter } from './notifications'
import { signalAlertKey } from './telegram-text'
import { generateVapidKeys } from './web-push'

type Insight = WorkspaceAnalysis['insights'][number]

const insight = {
  id: 'CAC_PLAN_EXCEEDED:2026-09-01T00:00:00.000Z',
  type: 'CAC_PLAN_EXCEEDED',
  severity: 'critical',
  trust: 'DERIVED',
  titleKey: 'insight.cacPlanExceeded',
  params: {},
  magnitude: 0.5,
  evidence: [],
  period: { from: '2026-09-01T00:00:00.000Z', to: '2026-10-01T00:00:00.000Z' },
  comparisonPeriod: {
    from: '2026-09-01T00:00:00.000Z',
    to: '2026-10-01T00:00:00.000Z',
  },
  affected: [{ kind: 'channel', id: 'google:paid' }],
  nextView: 'sources',
  calculationVersion: 1,
} satisfies Insight

describe('CAC plan cabinet and browser notification dedupe', () => {
  it('records and pushes a mature-period CAC signal only once across local dates', async () => {
    const store = new MemoryNotificationStore()
    const pushed: string[] = []
    const center = new NotificationCenter(
      store,
      undefined,
      () => new Date('2026-10-09T09:00:00.000Z'),
      async (_subscription, payload) => {
        pushed.push(payload.tag ?? '')
        return 'sent'
      },
    )
    const browserKey = generateVapidKeys().publicKey
    await store.saveSubscription('usr_cac', {
      endpoint: 'https://web.push.apple.com/cac-plan-test',
      p256dh: browserKey,
      auth: Buffer.alloc(16, 7).toString('base64url'),
      userAgent: 'test',
    })

    const firstKey = signalAlertKey(insight, '2026-10-09')
    const nextDayKey = signalAlertKey(insight, '2026-10-10')
    expect(firstKey).toBe(`signal:${insight.id}`)
    expect(nextDayKey).toBe(firstKey)

    const notification = {
      userId: 'usr_cac',
      workspaceId: 'ws_cac',
      kind: 'signal' as const,
      title: 'AERA заметила изменения',
      body: 'CAC выше плана',
      urgent: true,
    }
    expect(await center.notify({ ...notification, dedupKey: firstKey })).toBe(true)
    expect(await center.notify({ ...notification, dedupKey: nextDayKey })).toBe(false)

    const feed = await store.listNotifications('usr_cac', 10)
    expect(feed.items).toHaveLength(1)
    expect(feed.items[0]?.dedupKey).toBe(firstKey)
    expect(pushed).toEqual([firstKey])
  })
})
