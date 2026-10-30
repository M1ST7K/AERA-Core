import { MemoryNotificationStore } from '@aera/db'
import { acceptedDelivery, retryableDelivery, type DeliveryResult } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import type { NoticeChannelAdapter } from './channels'
import { NotificationCenter } from './notifications'

const KEY = Buffer.alloc(32, 7).toString('base64')

function setup() {
  let now = new Date('2026-10-30T12:00:00.000Z')
  const store = new MemoryNotificationStore()
  const center = new NotificationCenter(store, KEY, () => now, async () => 'sent')
  const event = {
    userId: 'user_1',
    workspaceId: 'ws_1',
    kind: 'signal' as const,
    title: 'Сигнал',
    body: 'Текст',
    link: '/sales',
    dedupKey: 'signal:1',
  }
  return {
    store,
    center,
    event,
    setNow(value: string) {
      now = new Date(value)
    },
  }
}

async function notificationId(store: MemoryNotificationStore) {
  return (await store.listNotifications('user_1', 10)).items[0]!.id
}

describe('notice retry in-flight state', () => {
  it('persists sending before the retry reaches the adapter', async () => {
    const { store, center, event, setNow } = setup()
    let calls = 0
    let statusDuringRetry: string | undefined
    const adapter: NoticeChannelAdapter = {
      channel: 'max',
      send: async (): Promise<DeliveryResult> => {
        calls += 1
        if (calls === 1) return retryableDelivery('TEMPORARY')
        const id = await notificationId(store)
        statusDuringRetry = (await store.listDeliveries('user_1', [id]))[0]?.status
        return acceptedDelivery('mid-2')
      },
    }
    center.useChannels([adapter])

    await center.notify(event)
    setNow('2026-10-30T12:01:00.000Z')
    expect(await center.retryDeliveries()).toBe(1)

    const id = await notificationId(store)
    expect(statusDuringRetry).toBe('sending')
    expect(await store.listDeliveries('user_1', [id])).toMatchObject([
      { status: 'sent', attempts: 2, providerMessageId: 'mid-2', nextAttemptAt: null },
    ])
  })

  it('turns an expired sending lease into unknown and never sends it again', async () => {
    const { store, center, event, setNow } = setup()
    let calls = 0
    const adapter: NoticeChannelAdapter = {
      channel: 'max',
      send: async () => {
        calls += 1
        return calls === 1 ? retryableDelivery('TEMPORARY') : acceptedDelivery('duplicate')
      },
    }
    center.useChannels([adapter])

    await center.notify(event)
    const id = await notificationId(store)
    const due = '2026-10-30T12:01:00.000Z'
    const leaseUntil = '2026-10-30T12:06:00.000Z'
    const claimed = await store.claimDeliveries(due, leaseUntil, 10)
    expect(claimed).toHaveLength(1)
    expect(await store.markDeliverySending(id, 'ws_1', 'max', due)).toBe(true)

    // Simulate a process dying after the provider may have accepted the message but before the
    // final outcome was persisted. The next sweep must not retry this delivery.
    setNow('2026-10-30T12:07:00.000Z')
    expect(await center.retryDeliveries()).toBe(0)
    expect(calls).toBe(1)
    expect(await store.listDeliveries('user_1', [id])).toMatchObject([
      {
        status: 'unknown',
        code: 'DELIVERY_OUTCOME_UNKNOWN',
        attempts: 1,
        nextAttemptAt: null,
      },
    ])
  })
})
