import { describe, expect, it } from 'vitest'
import {
  MemoryNotificationEmailDelivery,
  MemoryNotificationRepository,
  NotificationDeliveryWorker,
  NotificationPreferenceError,
  NotificationService,
} from './index'

const at = '2026-10-01T06:00:00.000Z'

describe('notifications', () => {
  it('deduplicates one user event and hides email-only rows from in-app queries', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)
    await service.setPreference(
      'user_1',
      'PAYMENT_FAILED',
      { emailEnabled: true, inAppEnabled: false },
      at,
    )
    const input = {
      id: 'ntf_1',
      userId: 'user_1',
      workspaceId: 'ws_1',
      type: 'PAYMENT_FAILED' as const,
      severity: 'CRITICAL' as const,
      title: 'Payment failed',
      body: 'Check billing.',
      dedupeKey: 'payment:pay_1',
      createdAt: at,
    }
    expect((await service.emit(input)).created).toBe(true)
    expect((await service.emit({ ...input, id: 'ntf_2' })).created).toBe(false)
    expect(await service.listForUser('user_1')).toEqual([])
    expect(await service.unreadCount('user_1')).toBe(0)

    const claimed = await repo.claimEmailBatch({
      workerId: 'worker_1',
      now: at,
      leaseUntil: '2026-10-01T06:01:00.000Z',
      limit: 10,
    })
    expect(claimed).toHaveLength(1)
    expect(claimed[0]).toMatchObject({
      id: 'ntf_1',
      inAppVisible: false,
      emailState: 'PROCESSING',
      emailAttempts: 1,
    })
  })

  it('never allows security alerts to be disabled', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)
    await expect(
      service.setPreference(
        'user_1',
        'SECURITY_ALERT',
        { emailEnabled: false, inAppEnabled: true },
        at,
      ),
    ).rejects.toBeInstanceOf(NotificationPreferenceError)

    const emitted = await service.emit({
      id: 'security_1',
      userId: 'user_1',
      type: 'SECURITY_ALERT',
      severity: 'CRITICAL',
      title: 'Security',
      body: 'Password changed.',
      dedupeKey: 'security:audit_1',
      createdAt: at,
      channels: { email: false, inApp: false },
    })
    expect(emitted.notification).toMatchObject({
      inAppVisible: true,
      emailState: 'PENDING',
    })
    expect(await service.unreadCount('user_1')).toBe(1)
  })

  it('retries email delivery with a leased durable row', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)
    await service.emit({
      id: 'ntf_retry',
      userId: 'user_1',
      type: 'SYNC_FAILED',
      severity: 'WARNING',
      title: 'Sync failed',
      body: 'Try again.',
      dedupeKey: 'sync:job_1',
      createdAt: at,
    })

    let now = new Date(at)
    let attempts = 0
    const worker = new NotificationDeliveryWorker(
      repo,
      {
        async get() {
          return { email: 'owner@example.com', firstName: 'Owner', status: 'ACTIVE' as const }
        },
      },
      {
        async send() {
          attempts += 1
          if (attempts === 1) throw new Error('temporary')
        },
      },
      { workerId: 'mailer_1', now: () => now, maxAttempts: 3 },
    )

    expect(await worker.tick()).toBe(1)
    expect(await repo.get('ntf_retry')).toMatchObject({
      emailState: 'FAILED',
      emailAttempts: 1,
    })

    now = new Date('2026-10-01T06:01:00.000Z')
    expect(await worker.tick()).toBe(1)
    expect(await repo.get('ntf_retry')).toMatchObject({
      emailState: 'SENT',
      emailAttempts: 2,
      emailLastError: null,
    })
  })

  it('delivers each claimed row once while its lease is active', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)
    await service.emit({
      id: 'ntf_lease',
      userId: 'user_1',
      type: 'TRIAL_ENDING',
      severity: 'WARNING',
      title: 'Trial',
      body: 'Ending soon.',
      dedupeKey: 'trial:1',
      createdAt: at,
    })
    const [first, second] = await Promise.all([
      repo.claimEmailBatch({
        workerId: 'worker_a',
        now: at,
        leaseUntil: '2026-10-01T06:01:00.000Z',
        limit: 1,
      }),
      repo.claimEmailBatch({
        workerId: 'worker_b',
        now: at,
        leaseUntil: '2026-10-01T06:01:00.000Z',
        limit: 1,
      }),
    ])
    expect(first.length + second.length).toBe(1)
  })

  it('uses the memory email adapter without leaking delivery into the service', async () => {
    const delivery = new MemoryNotificationEmailDelivery()
    await delivery.send({
      notificationId: 'ntf_1',
      userId: 'user_1',
      email: 'owner@example.com',
      firstName: 'Owner',
      type: 'TRIAL_ENDING',
      severity: 'WARNING',
      title: 'Trial ending',
      body: 'Three days left.',
      actionUrl: '#/settings/billing',
    })
    expect(delivery.messages).toHaveLength(1)
  })

  it('still emails mandatory security alerts to blocked accounts', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)
    const delivery = new MemoryNotificationEmailDelivery()
    await service.emit({
      id: 'ntf_blocked_security',
      userId: 'blocked_user',
      type: 'SECURITY_ALERT',
      severity: 'CRITICAL',
      title: 'Account blocked',
      body: 'Your account was blocked.',
      dedupeKey: 'security:block',
      createdAt: at,
    })
    const worker = new NotificationDeliveryWorker(
      repo,
      {
        async get() {
          return {
            email: 'blocked@example.com',
            firstName: 'Blocked',
            status: 'BLOCKED' as const,
          }
        },
      },
      delivery,
      { workerId: 'mailer_security', now: () => new Date(at) },
    )
    expect(await worker.tick()).toBe(1)
    expect(delivery.messages).toHaveLength(1)
  })

})
