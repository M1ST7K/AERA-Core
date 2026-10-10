import { NotificationService } from '@aera/notifications'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDb, type PgliteDb } from './index'
import { DrizzleNotificationRepository } from './notification-store'
import { users } from './schema'

let pg: { db: PgliteDb; close: () => Promise<void> }
let repo: DrizzleNotificationRepository
let service: NotificationService

beforeAll(async () => {
  pg = await createPgliteDb()
  repo = new DrizzleNotificationRepository(pg.db)
  service = new NotificationService(repo)
  await pg.db.insert(users).values({
    id: 'notification_user',
    email: 'notifications@example.com',
    displayName: 'Notifications',
    firstName: 'Notifications',
    lastName: null,
    emailVerifiedAt: '2026-10-01T06:00:00.000Z',
    status: 'ACTIVE',
  })
}, 60_000)

afterAll(async () => {
  await pg.close()
})

describe('PostgreSQL notification persistence', () => {
  it('deduplicates by user and event key', async () => {
    const first = await service.emit({
      id: 'db_ntf_1',
      userId: 'notification_user',
      type: 'SECURITY_ALERT',
      severity: 'CRITICAL',
      title: 'Security',
      body: 'Password changed.',
      dedupeKey: 'security:audit_1',
      createdAt: '2026-10-01T06:00:00.000Z',
    })
    const duplicate = await service.emit({
      id: 'db_ntf_2',
      userId: 'notification_user',
      type: 'SECURITY_ALERT',
      severity: 'CRITICAL',
      title: 'Security duplicate',
      body: 'Should dedupe.',
      dedupeKey: 'security:audit_1',
      createdAt: '2026-10-01T06:00:01.000Z',
    })
    expect(first.created).toBe(true)
    expect(duplicate.created).toBe(false)
    expect(duplicate.notification.id).toBe('db_ntf_1')
  })

  it('keeps email-only notifications out of in-app queries', async () => {
    await service.setPreference(
      'notification_user',
      'PAYMENT_FAILED',
      { emailEnabled: true, inAppEnabled: false },
      '2026-10-01T06:01:00.000Z',
    )
    await service.emit({
      id: 'db_ntf_email_only',
      userId: 'notification_user',
      type: 'PAYMENT_FAILED',
      severity: 'CRITICAL',
      title: 'Payment failed',
      body: 'Email only.',
      dedupeKey: 'payment:email-only',
      createdAt: '2026-10-01T06:01:01.000Z',
    })
    expect((await service.listForUser('notification_user')).map((row) => row.id)).not.toContain(
      'db_ntf_email_only',
    )
  })

  it('allows only one worker to claim one due email row', async () => {
    await service.emit({
      id: 'db_ntf_claim',
      userId: 'notification_user',
      type: 'SYNC_FAILED',
      severity: 'WARNING',
      title: 'Sync failed',
      body: 'Retry.',
      dedupeKey: 'sync:claim',
      createdAt: '2026-10-01T06:02:00.000Z',
    })
    const [a, b] = await Promise.all([
      repo.claimEmailBatch({
        workerId: 'mailer_a',
        now: '2026-10-01T06:02:00.000Z',
        leaseUntil: '2026-10-01T06:03:00.000Z',
        limit: 10,
      }),
      repo.claimEmailBatch({
        workerId: 'mailer_b',
        now: '2026-10-01T06:02:00.000Z',
        leaseUntil: '2026-10-01T06:03:00.000Z',
        limit: 10,
      }),
    ])
    const claimed = [...a, ...b].filter((row) => row.id === 'db_ntf_claim')
    expect(claimed).toHaveLength(1)
    expect(claimed[0]).toMatchObject({ emailState: 'PROCESSING', emailAttempts: 1 })
  })

  it('enforces mandatory security preferences at the database boundary too', async () => {
    await expect(
      repo.savePreference({
        userId: 'notification_user',
        type: 'SECURITY_ALERT',
        emailEnabled: false,
        inAppEnabled: true,
        updatedAt: '2026-10-01T06:03:00.000Z',
      }),
    ).rejects.toThrow()
  })

  it('marks only visible in-app notifications as read', async () => {
    const before = await service.unreadCount('notification_user')
    expect(before).toBeGreaterThan(0)
    expect(
      await service.markRead(
        'notification_user',
        'db_ntf_email_only',
        '2026-10-01T06:04:00.000Z',
      ),
    ).toBe(false)
    expect(
      await service.markAllRead('notification_user', '2026-10-01T06:04:00.000Z'),
    ).toBeGreaterThan(0)
    expect(await service.unreadCount('notification_user')).toBe(0)
  })
})
