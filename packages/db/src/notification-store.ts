import { randomUUID } from 'node:crypto'
import type { NoticeCopyChannel, NoticeDeliveryStatus } from '@aera/domain'
import { and, asc, count, desc, eq, inArray, isNull, lte } from 'drizzle-orm'
import {
  notificationDeliveries,
  userNotificationSettings,
  userNotifications,
  webPushKeys,
  webPushSubscriptions,
  type NotificationKind,
} from './notification-schema'
import type { AeraDatabase } from './store'

export type AppNotification = {
  id: string
  userId: string
  workspaceId: string
  kind: NotificationKind
  title: string
  body: string
  link: string | null
  dedupKey: string
  createdAt: string
  readAt: string | null
}
export type NotificationSettings = {
  digest: boolean
  signals: boolean
  dataProblems: boolean
  trial: boolean
  /** Copy notices to the linked MAX chat. */
  channelMax: boolean
  /** Copy notices to the account email. */
  channelEmail: boolean
}
export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  digest: true,
  signals: true,
  dataProblems: true,
  trial: true,
  channelMax: true,
  channelEmail: false,
}

/** One copy of a notice to another channel and what its send proved. */
export type NotificationDelivery = {
  notificationId: string
  channel: NoticeCopyChannel
  status: NoticeDeliveryStatus
  attempts: number
  code: string | null
  providerMessageId: string | null
  nextAttemptAt: string | null
  updatedAt: string
}
export type StoredPushSubscription = {
  endpoint: string
  p256dh: string
  auth: string
  userAgent: string | null
}
export type SealedVapidKeys = {
  publicKey: string
  privateKey: { iv: string; tag: string; ciphertext: string }
}

export interface NotificationStore {
  /** Inserts once per (user, dedupKey); returns false when the event was already recorded. */
  insertNotification(notification: AppNotification): Promise<boolean>
  listNotifications(
    userId: string,
    limit: number,
  ): Promise<{ items: AppNotification[]; unread: number }>
  markRead(userId: string, ids: readonly string[] | null, at: string): Promise<void>
  getSettings(userId: string): Promise<NotificationSettings>
  updateSettings(
    userId: string,
    patch: Partial<NotificationSettings>,
    at: string,
  ): Promise<NotificationSettings>
  listSubscriptions(userId: string): Promise<StoredPushSubscription[]>
  saveSubscription(userId: string, subscription: StoredPushSubscription, at: string): Promise<void>
  deleteSubscription(endpoint: string, userId?: string): Promise<void>
  markPushDelivered(endpoint: string, at: string): Promise<void>
  getVapidKeys(): Promise<SealedVapidKeys | undefined>
  /** Stores the first key pair; a concurrent writer wins and its keys are returned. */
  initVapidKeys(keys: SealedVapidKeys, at: string): Promise<SealedVapidKeys>
  saveDelivery(delivery: NotificationDelivery): Promise<void>
  /** Copies waiting for another attempt, with their notice, oldest first. */
  dueDeliveries(
    at: string,
    limit: number,
  ): Promise<Array<{ delivery: NotificationDelivery; notification: AppNotification }>>
  listDeliveries(
    userId: string,
    notificationIds: readonly string[],
  ): Promise<NotificationDelivery[]>
}

const iso = (value: string) => new Date(value).toISOString()

function dto(row: typeof userNotifications.$inferSelect): AppNotification {
  return {
    id: row.id,
    userId: row.userId,
    workspaceId: row.workspaceId,
    kind: row.kind,
    title: row.title,
    body: row.body,
    link: row.link,
    dedupKey: row.dedupKey,
    createdAt: iso(row.createdAt),
    readAt: row.readAt ? iso(row.readAt) : null,
  }
}

function deliveryDto(row: typeof notificationDeliveries.$inferSelect): NotificationDelivery {
  return {
    notificationId: row.notificationId,
    channel: row.channel as NoticeCopyChannel,
    status: row.status as NoticeDeliveryStatus,
    attempts: row.attempts,
    code: row.code,
    providerMessageId: row.providerMessageId,
    nextAttemptAt: row.nextAttemptAt ? iso(row.nextAttemptAt) : null,
    updatedAt: iso(row.updatedAt),
  }
}

export class DrizzleNotificationStore implements NotificationStore {
  constructor(private readonly db: AeraDatabase) {}

  async insertNotification(notification: AppNotification): Promise<boolean> {
    const inserted = await this.db
      .insert(userNotifications)
      .values(notification)
      .onConflictDoNothing({ target: [userNotifications.userId, userNotifications.dedupKey] })
      .returning({ id: userNotifications.id })
    return inserted.length > 0
  }

  async listNotifications(userId: string, limit: number) {
    const rows = await this.db
      .select()
      .from(userNotifications)
      .where(eq(userNotifications.userId, userId))
      .orderBy(desc(userNotifications.createdAt))
      .limit(limit)
    const [unread] = await this.db
      .select({ value: count() })
      .from(userNotifications)
      .where(and(eq(userNotifications.userId, userId), isNull(userNotifications.readAt)))
    return { items: rows.map(dto), unread: Number(unread?.value ?? 0) }
  }

  async markRead(userId: string, ids: readonly string[] | null, at: string) {
    const scope = and(eq(userNotifications.userId, userId), isNull(userNotifications.readAt))
    await this.db
      .update(userNotifications)
      .set({ readAt: at })
      .where(ids ? and(scope, inArray(userNotifications.id, [...ids])) : scope)
  }

  async getSettings(userId: string): Promise<NotificationSettings> {
    const [row] = await this.db
      .select()
      .from(userNotificationSettings)
      .where(eq(userNotificationSettings.userId, userId))
      .limit(1)
    return row
      ? {
          digest: row.digest,
          signals: row.signals,
          dataProblems: row.dataProblems,
          trial: row.trial,
          channelMax: row.channelMax,
          channelEmail: row.channelEmail,
        }
      : { ...DEFAULT_NOTIFICATION_SETTINGS }
  }

  async updateSettings(userId: string, patch: Partial<NotificationSettings>, at: string) {
    const next = { ...(await this.getSettings(userId)), ...patch }
    await this.db
      .insert(userNotificationSettings)
      .values({ userId, ...next, updatedAt: at })
      .onConflictDoUpdate({
        target: userNotificationSettings.userId,
        set: { ...next, updatedAt: at },
      })
    return next
  }

  async listSubscriptions(userId: string): Promise<StoredPushSubscription[]> {
    const rows = await this.db
      .select()
      .from(webPushSubscriptions)
      .where(eq(webPushSubscriptions.userId, userId))
    return rows.map((row) => ({
      endpoint: row.endpoint,
      p256dh: row.p256dh,
      auth: row.auth,
      userAgent: row.userAgent,
    }))
  }

  async saveSubscription(userId: string, subscription: StoredPushSubscription, at: string) {
    // An endpoint belongs to one browser; re-subscribing after a sign-in moves it to that user.
    await this.db
      .insert(webPushSubscriptions)
      .values({ id: `wps_${randomUUID()}`, userId, ...subscription, createdAt: at })
      .onConflictDoUpdate({
        target: webPushSubscriptions.endpoint,
        set: {
          userId,
          p256dh: subscription.p256dh,
          auth: subscription.auth,
          userAgent: subscription.userAgent,
        },
      })
  }

  async deleteSubscription(endpoint: string, userId?: string) {
    await this.db
      .delete(webPushSubscriptions)
      .where(
        userId
          ? and(
              eq(webPushSubscriptions.endpoint, endpoint),
              eq(webPushSubscriptions.userId, userId),
            )
          : eq(webPushSubscriptions.endpoint, endpoint),
      )
  }

  async markPushDelivered(endpoint: string, at: string) {
    await this.db
      .update(webPushSubscriptions)
      .set({ lastSuccessAt: at })
      .where(eq(webPushSubscriptions.endpoint, endpoint))
  }

  async getVapidKeys(): Promise<SealedVapidKeys | undefined> {
    const [row] = await this.db
      .select()
      .from(webPushKeys)
      .where(eq(webPushKeys.id, 'vapid'))
      .limit(1)
    return row
      ? {
          publicKey: row.publicKey,
          privateKey: { iv: row.privateIv, tag: row.privateTag, ciphertext: row.privateCiphertext },
        }
      : undefined
  }

  async initVapidKeys(keys: SealedVapidKeys, at: string): Promise<SealedVapidKeys> {
    await this.db
      .insert(webPushKeys)
      .values({
        id: 'vapid',
        publicKey: keys.publicKey,
        privateIv: keys.privateKey.iv,
        privateTag: keys.privateKey.tag,
        privateCiphertext: keys.privateKey.ciphertext,
        createdAt: at,
      })
      .onConflictDoNothing({ target: webPushKeys.id })
    return (await this.getVapidKeys())!
  }

  async saveDelivery(delivery: NotificationDelivery) {
    const row = { ...delivery }
    await this.db
      .insert(notificationDeliveries)
      .values(row)
      .onConflictDoUpdate({
        target: [notificationDeliveries.notificationId, notificationDeliveries.channel],
        set: {
          status: row.status,
          attempts: row.attempts,
          code: row.code,
          providerMessageId: row.providerMessageId,
          nextAttemptAt: row.nextAttemptAt,
          updatedAt: row.updatedAt,
        },
      })
  }

  async dueDeliveries(at: string, limit: number) {
    const rows = await this.db
      .select({ delivery: notificationDeliveries, notification: userNotifications })
      .from(notificationDeliveries)
      .innerJoin(userNotifications, eq(userNotifications.id, notificationDeliveries.notificationId))
      .where(
        and(
          eq(notificationDeliveries.status, 'retrying'),
          lte(notificationDeliveries.nextAttemptAt, at),
        ),
      )
      .orderBy(asc(notificationDeliveries.nextAttemptAt))
      .limit(limit)
    return rows.map((row) => ({
      delivery: deliveryDto(row.delivery),
      notification: dto(row.notification),
    }))
  }

  async listDeliveries(userId: string, notificationIds: readonly string[]) {
    if (!notificationIds.length) return []
    const rows = await this.db
      .select({ delivery: notificationDeliveries })
      .from(notificationDeliveries)
      .innerJoin(userNotifications, eq(userNotifications.id, notificationDeliveries.notificationId))
      .where(
        and(
          eq(userNotifications.userId, userId),
          inArray(notificationDeliveries.notificationId, [...notificationIds]),
        ),
      )
    return rows.map((row) => deliveryDto(row.delivery))
  }
}

/** In-memory notification state for the local demo and tests. */
export class MemoryNotificationStore implements NotificationStore {
  private readonly notifications: AppNotification[] = []
  private readonly settings = new Map<string, NotificationSettings>()
  private readonly subscriptions = new Map<string, StoredPushSubscription & { userId: string }>()
  private vapid: SealedVapidKeys | undefined
  private readonly deliveries = new Map<string, NotificationDelivery>()

  async insertNotification(notification: AppNotification) {
    if (
      this.notifications.some(
        (item) => item.userId === notification.userId && item.dedupKey === notification.dedupKey,
      )
    )
      return false
    this.notifications.push({ ...notification })
    return true
  }

  async listNotifications(userId: string, limit: number) {
    const mine = this.notifications
      .filter((item) => item.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return {
      items: mine.slice(0, limit).map((item) => ({ ...item })),
      unread: mine.filter((item) => !item.readAt).length,
    }
  }

  async markRead(userId: string, ids: readonly string[] | null, at: string) {
    for (const item of this.notifications)
      if (item.userId === userId && !item.readAt && (!ids || ids.includes(item.id)))
        item.readAt = at
  }

  async getSettings(userId: string) {
    return { ...(this.settings.get(userId) ?? DEFAULT_NOTIFICATION_SETTINGS) }
  }

  async updateSettings(userId: string, patch: Partial<NotificationSettings>) {
    const next = { ...(await this.getSettings(userId)), ...patch }
    this.settings.set(userId, next)
    return { ...next }
  }

  async listSubscriptions(userId: string) {
    return [...this.subscriptions.values()]
      .filter((item) => item.userId === userId)
      .map(({ userId: _owner, ...item }) => item)
  }

  async saveSubscription(userId: string, subscription: StoredPushSubscription) {
    this.subscriptions.set(subscription.endpoint, { ...subscription, userId })
  }

  async deleteSubscription(endpoint: string, userId?: string) {
    const existing = this.subscriptions.get(endpoint)
    if (existing && (!userId || existing.userId === userId)) this.subscriptions.delete(endpoint)
  }

  async markPushDelivered() {}

  async getVapidKeys() {
    return this.vapid
  }

  async initVapidKeys(keys: SealedVapidKeys) {
    this.vapid ??= keys
    return this.vapid
  }

  async saveDelivery(delivery: NotificationDelivery) {
    this.deliveries.set(`${delivery.notificationId}:${delivery.channel}`, { ...delivery })
  }

  async dueDeliveries(at: string, limit: number) {
    return [...this.deliveries.values()]
      .filter((item) => item.status === 'retrying' && (item.nextAttemptAt ?? '') <= at)
      .sort((a, b) => (a.nextAttemptAt ?? '').localeCompare(b.nextAttemptAt ?? ''))
      .slice(0, limit)
      .flatMap((delivery) => {
        const notification = this.notifications.find((item) => item.id === delivery.notificationId)
        return notification
          ? [{ delivery: { ...delivery }, notification: { ...notification } }]
          : []
      })
  }

  async listDeliveries(userId: string, notificationIds: readonly string[]) {
    return [...this.deliveries.values()]
      .filter(
        (item) =>
          notificationIds.includes(item.notificationId) &&
          this.notifications.some((n) => n.id === item.notificationId && n.userId === userId),
      )
      .map((item) => ({ ...item }))
  }
}
