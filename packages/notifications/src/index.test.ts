import { describe, expect, it } from 'vitest'
import {
  MemoryNotificationEmailDelivery,
  MemoryNotificationRepository,
  NotificationDeliveryWorker,
  NotificationPreferenceError,
  NotificationService,
  NotificationValidationError,
  ResendNotificationEmailDelivery,
} from './index'

const at = '2026-10-01T06:00:00.000Z'

function event(overrides: Partial<Parameters<NotificationService['emit']>[0]> = {}) {
  return {
    id: 'notification_1',
    userId: 'user_1',
    workspaceId: 'ws_1',
    type: 'PAYMENT_FAILED' as const,
    severity: 'WARNING' as const,
    title: 'Payment failed',
    body: 'Update your payment method.',
    actionUrl: '/settings/billing',
    dedupeKey: 'payment_failed:invoice_1',
    createdAt: at,
    ...overrides,
  }
}

describe('notifications domain', () => {
  it('deduplicates the same user event and exposes it once in-app', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)

    expect((await service.emit(event())).created).toBe(true)
    expect((await service.emit(event({ id: 'notification_duplicate' }))).created).toBe(false)
    expect(await service.unreadCount('user_1')).toBe(1)
    expect(await service.listForUser('user_1')).toHaveLength(1)
  })

  it('keeps email-only notifications out of the in-app inbox', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)

    const emitted = await service.emit(
      event({
        channels: { email: true, inApp: false },
        dedupeKey: 'email-only',
      }),
    )
    expect(emitted.notification.inAppVisible).toBe(false)
    expect(emitted.notification.emailState).toBe('PENDING')
    expect(await service.listForUser('user_1')).toEqual([])
    expect(await service.unreadCount('user_1')).toBe(0)
    expect(await service.markRead('user_1', emitted.notification.id, at)).toBe(false)

    const claimed = await repo.claimEmailBatch({
      workerId: 'worker_1',
      now: at,
      leaseUntil: '2026-10-01T06:01:00.000Z',
      limit: 10,
    })
    expect(claimed).toHaveLength(1)
  })

  it('does not let users disable mandatory security notifications', async () => {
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

    const emitted = await service.emit(
      event({
        type: 'SECURITY_ALERT',
        severity: 'CRITICAL',
        channels: { email: false, inApp: false },
        dedupeKey: 'security:session_reuse',
      }),
    )
    expect(emitted.notification.inAppVisible).toBe(true)
    expect(emitted.notification.emailState).toBe('PENDING')
  })

  it('accepts only internal AERA action paths', async () => {
    const service = new NotificationService(new MemoryNotificationRepository())
    await expect(
      service.emit(event({ actionUrl: 'https://evil.example/phish', dedupeKey: 'external-url' })),
    ).rejects.toBeInstanceOf(NotificationValidationError)
    await expect(
      service.emit(event({ actionUrl: '//evil.example/phish', dedupeKey: 'scheme-relative' })),
    ).rejects.toBeInstanceOf(NotificationValidationError)
    await expect(
      service.emit(event({ actionUrl: '/settings\\billing', dedupeKey: 'backslash' })),
    ).rejects.toBeInstanceOf(NotificationValidationError)

    const ok = await service.emit(event({ actionUrl: '/settings/billing', dedupeKey: 'safe-url' }))
    expect(ok.notification.actionUrl).toBe('/settings/billing')
  })

  it('leases email delivery and retries failed sends with bounded backoff', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)
    await service.emit(event({ dedupeKey: 'delivery-retry' }))

    let calls = 0
    const worker = new NotificationDeliveryWorker(
      repo,
      {
        get: async () => ({
          email: 'user@example.com',
          firstName: 'User',
          active: true,
        }),
      },
      {
        send: async () => {
          calls += 1
          if (calls === 1) throw new Error('provider unavailable')
        },
      },
      {
        workerId: 'worker_1',
        now: () => new Date(at),
        leaseMs: 60_000,
        maxAttempts: 5,
      },
    )

    expect(await worker.tick()).toBe(1)
    expect(await repo.get('notification_1')).toMatchObject({
      emailState: 'FAILED',
      emailAttempts: 1,
      emailNextAttemptAt: '2026-10-01T06:00:30.000Z',
    })

    const later = new NotificationDeliveryWorker(
      repo,
      { get: async () => ({ email: 'user@example.com', firstName: 'User', active: true }) },
      new MemoryNotificationEmailDelivery(),
      {
        workerId: 'worker_2',
        now: () => new Date('2026-10-01T06:00:31.000Z'),
      },
    )
    expect(await later.tick()).toBe(1)
    expect(await repo.get('notification_1')).toMatchObject({
      emailState: 'SENT',
      emailAttempts: 2,
      emailNextAttemptAt: null,
    })
  })

  it('fences an older overlapping tick even when the same process reclaims the expired lease', async () => {
    const repo = new MemoryNotificationRepository()
    const service = new NotificationService(repo)
    await service.emit(event({ dedupeKey: 'overlapping-claim' }))

    let currentNow = new Date(at)
    let sends = 0
    let releaseFirst!: () => void
    let signalFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve
    })
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const worker = new NotificationDeliveryWorker(
      repo,
      { get: async () => ({ email: 'user@example.com', firstName: 'User', active: true }) },
      {
        send: async () => {
          sends += 1
          if (sends === 1) {
            signalFirstStarted()
            await firstBlocked
            return
          }
          throw new Error('second claim failed')
        },
      },
      {
        workerId: 'same_process',
        now: () => currentNow,
        leaseMs: 1_000,
        maxAttempts: 5,
      },
    )

    const staleTick = worker.tick()
    await firstStarted

    currentNow = new Date('2026-10-01T06:00:02.000Z')
    expect(await worker.tick()).toBe(1)
    expect(await repo.get('notification_1')).toMatchObject({
      emailState: 'FAILED',
      emailAttempts: 2,
      emailLastError: 'second claim failed',
    })

    releaseFirst()
    expect(await staleTick).toBe(1)
    expect(await repo.get('notification_1')).toMatchObject({
      emailState: 'FAILED',
      emailAttempts: 2,
      emailLastError: 'second claim failed',
    })
  })

  it('uses one stable Resend idempotency key for every retry of the same notification', async () => {
    const requests: RequestInit[] = []
    const doFetch: typeof fetch = async (_input, init) => {
      requests.push(init ?? {})
      return new Response(JSON.stringify({ id: 'email_1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const delivery = new ResendNotificationEmailDelivery(
      {
        apiKey: 're_test',
        from: 'AERA <notifications@example.com>',
        publicAppUrl: 'https://app.aera.example',
      },
      doFetch,
    )
    const message = {
      notificationId: 'notification_1',
      userId: 'user_1',
      email: 'user@example.com',
      firstName: 'User',
      type: 'PAYMENT_FAILED' as const,
      severity: 'CRITICAL' as const,
      title: 'Payment failed',
      body: 'Update payment method.',
      actionUrl: '/settings/billing',
    }

    await delivery.send(message)
    await delivery.send(message)

    expect(requests).toHaveLength(2)
    for (const request of requests) {
      expect(request.headers).toMatchObject({
        'idempotency-key': 'aera-notification/notification_1',
      })
    }
  })
})
