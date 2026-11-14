import { randomUUID } from 'node:crypto'
import type { NoticeCopyChannel, NoticeDeliveryStatus } from '@aera/domain'
import { and, asc, count, desc, eq, inArray, isNull, lte, or, sql } from 'drizzle-orm'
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
  taskReminders: boolean
  mentions: boolean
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
  taskReminders: true,
  mentions: true,
  channelMax: true,
  channelEmail: false,
}

/** One copy of a notice to another channel and what its send proved. */
export type NotificationDelivery = {
  notificationId: string
  workspaceId: string
  channel: NoticeCopyChannel
  status: NoticeDeliveryStatus
  attempts: number
  code: string | null
  providerMessageId: string | null
  /** Retry due time while retrying; lease expiry while sending. */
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
  /**
   * Claims copies whose retry is due, oldest first, with their notice. A claimed copy is not due
   * again until `leaseUntil`, so overlapping sweeps and replicas never send it twice.
   */
  claimDeliveries(
    at: string,
    leaseUntil: string,
    limit: number,
  ): Promise<Array<{ delivery: NotificationDelivery; notification: AppNotification }>>
  /** Persist the irreversible boundary immediately before the adapter can send the retry. */
  markDeliverySending(
    notificationId: string,
    workspaceId: string,
    channel: NoticeCopyChannel,
    at: string,
  ): Promise<boolean>
  /** Sending leases that expired have an unknown outcome and must never be retried blindly. */
  abandonUnknownDeliveries(at: string): Promise<number>
  listDeliveries(
    userId: string,
    notificationIds: readonly string[],
  ): Promise<NotificationDelivery[]>
}

const iso = (value: string) => new Date(value).toISOString()

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : ((result as { rows?: T[] }).rows ?? [])) as T[]
}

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
    workspaceId: row.workspaceId,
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
          taskReminders: row.taskReminders,
          mentions: row.mentions,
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
        setWhere: eq(notificationDeliveries.workspaceId, row.workspaceId),
      })
  }

  async claimDeliveries(at: string, leaseUntil: string, limit: number) {
    const claimed = rowsOf<{ notification_id: string; channel: string }>(
      await this.db.execute(sql`
        UPDATE notification_deliveries d SET next_attempt_at = ${leaseUntil}
        WHERE (d.notification_id, d.channel) IN (
          SELECT notification_id, channel FROM notification_deliveries
          WHERE status = 'retrying' AND next_attempt_at <= ${at}
          ORDER BY next_attempt_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING d.notification_id, d.channel`),
    )
    if (!claimed.length) return []
    const found = await this.db
      .select({ delivery: notificationDeliveries, notification: userNotifications })
      .from(notificationDeliveries)
      .innerJoin(
        userNotifications,
        and(
          eq(userNotifications.id, notificationDeliveries.notificationId),
          eq(userNotifications.workspaceId, notificationDeliveries.workspaceId),
        ),
      )
      .where(
        or(
          ...claimed.map((item) =>
            and(
              eq(notificationDeliveries.notificationId, item.notification_id),
              eq(notificationDeliveries.channel, item.channel),
            ),
          ),
        ),
      )
      .orderBy(asc(notificationDeliveries.updatedAt))
    return found.map((row) => ({
      delivery: deliveryDto(row.delivery),
      notification: dto(row.notification),
    }))
  }

  async markDeliverySending(
    notificationId: string,
    workspaceId: string,
    channel: NoticeCopyChannel,
    at: string,
  ) {
    const rows = await this.db
      .update(notificationDeliveries)
      .set({ status: 'sending', updatedAt: at })
      .where(
        and(
          eq(notificationDeliveries.notificationId, notificationId),
          eq(notificationDeliveries.workspaceId, workspaceId),
          eq(notificationDeliveries.channel, channel),
          eq(notificationDeliveries.status, 'retrying'),
        ),
      )
      .returning({ notificationId: notificationDeliveries.notificationId })
    return rows.length > 0
  }

  async abandonUnknownDeliveries(at: string) {
    const rows = await this.db
      .update(notificationDeliveries)
      .set({
        status: 'unknown',
        code: 'DELIVERY_OUTCOME_UNKNOWN',
        providerMessageId: null,
        nextAttemptAt: null,
        updatedAt: at,
      })
      .where(
        and(
          eq(notificationDeliveries.status, 'sending'),
          lte(notificationDeliveries.nextAttemptAt, at),
        ),
      )
      .returning({ notificationId: notificationDeliveries.notificationId })
    return rows.length
  }

  async listDeliveries(userId: string, notificationIds: readonly string[]) {
    if (!notificationIds.length) return []
    const found = await this.db
      .select({ delivery: notificationDeliveries })
      .from(notificationDeliveries)
      .innerJoin(
        userNotifications,
        and(
          eq(userNotifications.id, notificationDeliveries.notificationId),
          eq(userNotifications.workspaceId, notificationDeliveries.workspaceId),
        ),
      )
      .where(
        and(
          eq(userNotifications.userId, userId),
          inArray(notificationDeliveries.notificationId, [...notificationIds]),
        ),
      )
    return found.map((row) => deliveryDto(row.delivery))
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

  async claimDeliveries(at: string, leaseUntil: string, limit: number) {
    return [...this.deliveries.values()]
      .filter((item) => item.status === 'retrying' && (item.nextAttemptAt ?? '') <= at)
      .sort((a, b) => (a.nextAttemptAt ?? '').localeCompare(b.nextAttemptAt ?? ''))
      .slice(0, limit)
      .flatMap((delivery) => {
        const notification = this.notifications.find(
          (item) =>
            item.id === delivery.notificationId && item.workspaceId === delivery.workspaceId,
        )
        if (!notification) return []
        delivery.nextAttemptAt = leaseUntil
        return [{ delivery: { ...delivery }, notification: { ...notification } }]
      })
  }

  async markDeliverySending(
    notificationId: string,
    workspaceId: string,
    channel: NoticeCopyChannel,
    at: string,
  ) {
    const delivery = this.deliveries.get(`${notificationId}:${channel}`)
    if (!delivery || delivery.workspaceId !== workspaceId || delivery.status !== 'retrying')
      return false
    delivery.status = 'sending'
    delivery.updatedAt = at
    return true
  }

  async abandonUnknownDeliveries(at: string) {
    let changed = 0
    for (const delivery of this.deliveries.values()) {
      if (
        delivery.status !== 'sending' ||
        delivery.nextAttemptAt === null ||
        delivery.nextAttemptAt > at
      )
        continue
      delivery.status = 'unknown'
      delivery.code = 'DELIVERY_OUTCOME_UNKNOWN'
      delivery.providerMessageId = null
      delivery.nextAttemptAt = null
      delivery.updatedAt = at
      changed += 1
    }
    return changed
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
