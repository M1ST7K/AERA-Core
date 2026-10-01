import type {
  Notification,
  NotificationPreference,
  NotificationRepository,
  NotificationType,
} from '@aera/notifications'
import { and, asc, count, desc, eq, isNull, lte, or, sql } from 'drizzle-orm'
import type { AeraDatabase } from './types'
import * as s from './schema'

type NotificationRow = typeof s.notifications.$inferSelect
type PreferenceRow = typeof s.notificationPreferences.$inferSelect

const toNotification = (row: NotificationRow): Notification => ({
  id: row.id,
  userId: row.userId,
  workspaceId: row.workspaceId,
  type: row.type,
  severity: row.severity,
  title: row.title,
  body: row.body,
  actionUrl: row.actionUrl,
  dedupeKey: row.dedupeKey,
  createdAt: row.createdAt,
  inAppVisible: row.inAppVisible,
  readAt: row.readAt,
  emailState: row.emailState,
  emailAttempts: row.emailAttempts,
  emailLastError: row.emailLastError,
  emailNextAttemptAt: row.emailNextAttemptAt,
  emailSentAt: row.emailSentAt,
  emailLeaseOwner: row.emailLeaseOwner,
  emailLeaseUntil: row.emailLeaseUntil,
})

const toPreference = (row: PreferenceRow): NotificationPreference => ({
  userId: row.userId,
  type: row.type,
  emailEnabled: row.emailEnabled,
  inAppEnabled: row.inAppEnabled,
  updatedAt: row.updatedAt,
})

export class DrizzleNotificationRepository implements NotificationRepository {
  constructor(private readonly db: AeraDatabase) {}

  async create(
    notification: Notification,
  ): Promise<{ notification: Notification; created: boolean }> {
    const inserted = await this.db
      .insert(s.notifications)
      .values({
        id: notification.id,
        userId: notification.userId,
        workspaceId: notification.workspaceId,
        type: notification.type,
        severity: notification.severity,
        title: notification.title,
        body: notification.body,
        actionUrl: notification.actionUrl,
        dedupeKey: notification.dedupeKey,
        createdAt: notification.createdAt,
        inAppVisible: notification.inAppVisible,
        readAt: notification.readAt,
        emailState: notification.emailState,
        emailAttempts: notification.emailAttempts,
        emailLastError: notification.emailLastError,
        emailNextAttemptAt: notification.emailNextAttemptAt,
        emailSentAt: notification.emailSentAt,
        emailLeaseOwner: notification.emailLeaseOwner,
        emailLeaseUntil: notification.emailLeaseUntil,
      })
      .onConflictDoNothing({
        target: [s.notifications.userId, s.notifications.dedupeKey],
      })
      .returning()
    if (inserted[0]) return { notification: toNotification(inserted[0]), created: true }

    const [existing] = await this.db
      .select()
      .from(s.notifications)
      .where(
        and(
          eq(s.notifications.userId, notification.userId),
          eq(s.notifications.dedupeKey, notification.dedupeKey),
        ),
      )
      .limit(1)
    if (!existing) throw new Error('Notification dedupe conflict resolved without persisted row')
    return { notification: toNotification(existing), created: false }
  }

  async get(notificationId: string): Promise<Notification | null> {
    const [row] = await this.db
      .select()
      .from(s.notifications)
      .where(eq(s.notifications.id, notificationId))
      .limit(1)
    return row ? toNotification(row) : null
  }

  async listForUser(
    userId: string,
    options: { unreadOnly?: boolean; limit?: number } = {},
  ): Promise<Notification[]> {
    const rows = await this.db
      .select()
      .from(s.notifications)
      .where(
        options.unreadOnly
          ? and(
              eq(s.notifications.userId, userId),
              eq(s.notifications.inAppVisible, true),
              isNull(s.notifications.readAt),
            )
          : and(eq(s.notifications.userId, userId), eq(s.notifications.inAppVisible, true)),
      )
      .orderBy(desc(s.notifications.createdAt))
      .limit(Math.max(1, Math.min(options.limit ?? 50, 100)))
    return rows.map(toNotification)
  }

  async unreadCount(userId: string): Promise<number> {
    const [row] = await this.db
      .select({ value: count() })
      .from(s.notifications)
      .where(
        and(
          eq(s.notifications.userId, userId),
          eq(s.notifications.inAppVisible, true),
          isNull(s.notifications.readAt),
        ),
      )
    return Number(row?.value ?? 0)
  }

  async markRead(userId: string, notificationId: string, at: string): Promise<boolean> {
    const rows = await this.db
      .update(s.notifications)
      .set({ readAt: at })
      .where(
        and(
          eq(s.notifications.id, notificationId),
          eq(s.notifications.userId, userId),
          eq(s.notifications.inAppVisible, true),
          isNull(s.notifications.readAt),
        ),
      )
      .returning({ id: s.notifications.id })
    if (rows.length > 0) return true
    const [existing] = await this.db
      .select({ id: s.notifications.id })
      .from(s.notifications)
      .where(
        and(
          eq(s.notifications.id, notificationId),
          eq(s.notifications.userId, userId),
          eq(s.notifications.inAppVisible, true),
        ),
      )
      .limit(1)
    return existing !== undefined
  }

  async markAllRead(userId: string, at: string): Promise<number> {
    const rows = await this.db
      .update(s.notifications)
      .set({ readAt: at })
      .where(
        and(
          eq(s.notifications.userId, userId),
          eq(s.notifications.inAppVisible, true),
          isNull(s.notifications.readAt),
        ),
      )
      .returning({ id: s.notifications.id })
    return rows.length
  }

  async getPreference(
    userId: string,
    type: NotificationType,
  ): Promise<NotificationPreference | null> {
    const [row] = await this.db
      .select()
      .from(s.notificationPreferences)
      .where(
        and(
          eq(s.notificationPreferences.userId, userId),
          eq(s.notificationPreferences.type, type),
        ),
      )
      .limit(1)
    return row ? toPreference(row) : null
  }

  async listPreferences(userId: string): Promise<NotificationPreference[]> {
    const rows = await this.db
      .select()
      .from(s.notificationPreferences)
      .where(eq(s.notificationPreferences.userId, userId))
      .orderBy(asc(s.notificationPreferences.type))
    return rows.map(toPreference)
  }

  async savePreference(preference: NotificationPreference): Promise<void> {
    await this.db
      .insert(s.notificationPreferences)
      .values({
        userId: preference.userId,
        type: preference.type,
        emailEnabled: preference.emailEnabled,
        inAppEnabled: preference.inAppEnabled,
        updatedAt: preference.updatedAt,
      })
      .onConflictDoUpdate({
        target: [s.notificationPreferences.userId, s.notificationPreferences.type],
        set: {
          emailEnabled: preference.emailEnabled,
          inAppEnabled: preference.inAppEnabled,
          updatedAt: preference.updatedAt,
        },
      })
  }

  async claimEmailBatch(input: {
    workerId: string
    now: string
    leaseUntil: string
    limit: number
  }): Promise<Notification[]> {
    const limit = Math.max(1, Math.min(input.limit, 100))
    const candidates = await this.db
      .select({ id: s.notifications.id })
      .from(s.notifications)
      .where(
        or(
          and(
            or(
              eq(s.notifications.emailState, 'PENDING'),
              eq(s.notifications.emailState, 'FAILED'),
            ),
            lte(s.notifications.emailNextAttemptAt, input.now),
          ),
          and(
            eq(s.notifications.emailState, 'PROCESSING'),
            lte(s.notifications.emailLeaseUntil, input.now),
          ),
        ),
      )
      .orderBy(asc(s.notifications.createdAt))
      .limit(limit * 2)

    const claimed: Notification[] = []
    for (const candidate of candidates) {
      if (claimed.length >= limit) break
      const [row] = await this.db
        .update(s.notifications)
        .set({
          emailState: 'PROCESSING',
          emailAttempts: sql`${s.notifications.emailAttempts} + 1`,
          emailLastError: null,
          emailLeaseOwner: input.workerId,
          emailLeaseUntil: input.leaseUntil,
        })
        .where(
          and(
            eq(s.notifications.id, candidate.id),
            or(
              and(
                or(
                  eq(s.notifications.emailState, 'PENDING'),
                  eq(s.notifications.emailState, 'FAILED'),
                ),
                lte(s.notifications.emailNextAttemptAt, input.now),
              ),
              and(
                eq(s.notifications.emailState, 'PROCESSING'),
                lte(s.notifications.emailLeaseUntil, input.now),
              ),
            ),
          ),
        )
        .returning()
      if (row) claimed.push(toNotification(row))
    }
    return claimed
  }

  async completeEmail(input: {
    notificationId: string
    workerId: string
    status: 'SENT' | 'SKIPPED' | 'FAILED'
    at: string
    nextAttemptAt?: string | null
    error?: string | null
  }): Promise<boolean> {
    const rows = await this.db
      .update(s.notifications)
      .set({
        emailState: input.status,
        emailSentAt: input.status === 'SENT' ? input.at : null,
        emailLastError: input.error ?? null,
        emailNextAttemptAt:
          input.status === 'FAILED' ? (input.nextAttemptAt ?? null) : null,
        emailLeaseOwner: null,
        emailLeaseUntil: null,
      })
      .where(
        and(
          eq(s.notifications.id, input.notificationId),
          eq(s.notifications.emailState, 'PROCESSING'),
          eq(s.notifications.emailLeaseOwner, input.workerId),
        ),
      )
      .returning({ id: s.notifications.id })
    return rows.length === 1
  }
}
