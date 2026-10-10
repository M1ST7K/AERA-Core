import { randomUUID } from 'node:crypto'

export const NOTIFICATION_TYPES = [
  'TRIAL_ENDING',
  'PAYMENT_FAILED',
  'SUBSCRIPTION_EXPIRED',
  'CRM_DISCONNECTED',
  'CRM_AUTH_REQUIRED',
  'SYNC_FAILED',
  'INVITATION',
  'SECURITY_ALERT',
] as const
export type NotificationType = (typeof NOTIFICATION_TYPES)[number]

export const NOTIFICATION_SEVERITIES = ['INFO', 'WARNING', 'CRITICAL'] as const
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITIES)[number]

export const NOTIFICATION_EMAIL_STATES = [
  'PENDING',
  'PROCESSING',
  'SENT',
  'FAILED',
  'SKIPPED',
] as const
export type NotificationEmailState = (typeof NOTIFICATION_EMAIL_STATES)[number]

export const MANDATORY_NOTIFICATION_TYPES = ['SECURITY_ALERT'] as const
export const notificationIsMandatory = (type: NotificationType): boolean =>
  (MANDATORY_NOTIFICATION_TYPES as readonly string[]).includes(type)

export type Notification = {
  id: string
  userId: string
  workspaceId: string | null
  type: NotificationType
  severity: NotificationSeverity
  title: string
  body: string
  actionUrl: string | null
  dedupeKey: string
  createdAt: string
  inAppVisible: boolean
  readAt: string | null
  emailState: NotificationEmailState
  emailAttempts: number
  emailLastError: string | null
  emailNextAttemptAt: string | null
  emailSentAt: string | null
  emailLeaseOwner: string | null
  emailLeaseUntil: string | null
}

export type NotificationPreference = {
  userId: string
  type: NotificationType
  emailEnabled: boolean
  inAppEnabled: boolean
  updatedAt: string
}

export interface NotificationRepository {
  create(notification: Notification): Promise<{ notification: Notification; created: boolean }>
  get(notificationId: string): Promise<Notification | null>
  listForUser(
    userId: string,
    options?: { unreadOnly?: boolean; limit?: number },
  ): Promise<Notification[]>
  unreadCount(userId: string): Promise<number>
  markRead(userId: string, notificationId: string, at: string): Promise<boolean>
  markAllRead(userId: string, at: string): Promise<number>
  getPreference(userId: string, type: NotificationType): Promise<NotificationPreference | null>
  listPreferences(userId: string): Promise<NotificationPreference[]>
  savePreference(preference: NotificationPreference): Promise<void>
  claimEmailBatch(input: {
    workerId: string
    now: string
    leaseUntil: string
    limit: number
  }): Promise<Notification[]>
  completeEmail(input: {
    notificationId: string
    workerId: string
    status: 'SENT' | 'SKIPPED' | 'FAILED'
    at: string
    nextAttemptAt?: string | null
    error?: string | null
  }): Promise<boolean>
}

export type EmitNotificationInput = {
  id: string
  userId: string
  workspaceId?: string | null
  type: NotificationType
  severity: NotificationSeverity
  title: string
  body: string
  actionUrl?: string | null
  dedupeKey: string
  createdAt: string
  channels?: {
    email?: boolean
    inApp?: boolean
  }
}

export class NotificationValidationError extends Error {
  constructor(readonly code: 'INVALID_ACTION_URL') {
    super(code)
    this.name = 'NotificationValidationError'
  }
}

function internalActionUrl(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = value.trim()
  if (
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\u0000-\u001f\u007f]/u.test(trimmed)
  )
    throw new NotificationValidationError('INVALID_ACTION_URL')
  return trimmed.slice(0, 1_000)
}

export class NotificationPreferenceError extends Error {
  constructor(readonly code: 'MANDATORY_NOTIFICATION') {
    super(code)
    this.name = 'NotificationPreferenceError'
  }
}

export class NotificationService {
  constructor(private readonly repo: NotificationRepository) {}

  async emit(
    input: EmitNotificationInput,
  ): Promise<{ notification: Notification; created: boolean }> {
    const preference = await this.repo.getPreference(input.userId, input.type)
    const mandatory = notificationIsMandatory(input.type)
    const inAppEnabled =
      mandatory || ((input.channels?.inApp ?? true) && preference?.inAppEnabled !== false)
    const emailEnabled =
      mandatory || ((input.channels?.email ?? true) && preference?.emailEnabled !== false)

    const notification: Notification = {
      id: input.id,
      userId: input.userId,
      workspaceId: input.workspaceId ?? null,
      type: input.type,
      severity: input.severity,
      title: input.title.slice(0, 180),
      body: input.body.slice(0, 4_000),
      actionUrl: internalActionUrl(input.actionUrl),
      dedupeKey: input.dedupeKey.slice(0, 300),
      createdAt: input.createdAt,
      inAppVisible: inAppEnabled,
      readAt: inAppEnabled ? null : input.createdAt,
      emailState: emailEnabled ? 'PENDING' : 'SKIPPED',
      emailAttempts: 0,
      emailLastError: null,
      emailNextAttemptAt: emailEnabled ? input.createdAt : null,
      emailSentAt: null,
      emailLeaseOwner: null,
      emailLeaseUntil: null,
    }
    return this.repo.create(notification)
  }

  listForUser(userId: string, options?: { unreadOnly?: boolean; limit?: number }) {
    return this.repo.listForUser(userId, options)
  }

  unreadCount(userId: string) {
    return this.repo.unreadCount(userId)
  }

  markRead(userId: string, notificationId: string, at: string) {
    return this.repo.markRead(userId, notificationId, at)
  }

  markAllRead(userId: string, at: string) {
    return this.repo.markAllRead(userId, at)
  }

  listPreferences(userId: string) {
    return this.repo.listPreferences(userId)
  }

  async setPreference(
    userId: string,
    type: NotificationType,
    input: { emailEnabled: boolean; inAppEnabled: boolean },
    at: string,
  ): Promise<NotificationPreference> {
    if (notificationIsMandatory(type) && (!input.emailEnabled || !input.inAppEnabled))
      throw new NotificationPreferenceError('MANDATORY_NOTIFICATION')
    const preference: NotificationPreference = {
      userId,
      type,
      emailEnabled: input.emailEnabled,
      inAppEnabled: input.inAppEnabled,
      updatedAt: at,
    }
    await this.repo.savePreference(preference)
    return preference
  }
}

export interface NotificationRecipientDirectory {
  get(userId: string): Promise<{ email: string; firstName: string; active: boolean } | null>
}

export type NotificationEmailMessage = {
  notificationId: string
  userId: string
  email: string
  firstName: string
  type: NotificationType
  severity: NotificationSeverity
  title: string
  body: string
  actionUrl: string | null
}

export interface NotificationEmailDelivery {
  send(message: NotificationEmailMessage): Promise<void>
}

const retryDelayMs = (attempt: number): number =>
  Math.min(6 * 60 * 60_000, 30_000 * 2 ** Math.max(0, attempt - 1))

export class NotificationDeliveryWorker {
  constructor(
    private readonly repo: NotificationRepository,
    private readonly recipients: NotificationRecipientDirectory,
    private readonly delivery: NotificationEmailDelivery,
    private readonly options: {
      workerId: string
      now?: () => Date
      leaseMs?: number
      maxAttempts?: number
    },
  ) {}

  async tick(limit = 25): Promise<number> {
    const now = this.options.now?.() ?? new Date()
    const leaseMs = this.options.leaseMs ?? 60_000
    const maxAttempts = this.options.maxAttempts ?? 5
    // Lease ownership belongs to this concrete claim, not to the long-lived process. This fences
    // an older overlapping tick if its lease expires and the same process legitimately reclaims.
    const leaseOwner = `${this.options.workerId}:${randomUUID()}`
    const claimed = await this.repo.claimEmailBatch({
      workerId: leaseOwner,
      now: now.toISOString(),
      leaseUntil: new Date(now.getTime() + leaseMs).toISOString(),
      limit,
    })

    await Promise.all(
      claimed.map(async (notification) => {
        const recipient = await this.recipients.get(notification.userId)
        if (!recipient || !recipient.active) {
          await this.repo.completeEmail({
            notificationId: notification.id,
            workerId: leaseOwner,
            status: 'SKIPPED',
            at: now.toISOString(),
            error: 'RECIPIENT_UNAVAILABLE',
          })
          return
        }

        try {
          await this.delivery.send({
            notificationId: notification.id,
            userId: notification.userId,
            email: recipient.email,
            firstName: recipient.firstName,
            type: notification.type,
            severity: notification.severity,
            title: notification.title,
            body: notification.body,
            actionUrl: notification.actionUrl,
          })
          await this.repo.completeEmail({
            notificationId: notification.id,
            workerId: leaseOwner,
            status: 'SENT',
            at: now.toISOString(),
          })
        } catch (error) {
          const exhausted = notification.emailAttempts >= maxAttempts
          await this.repo.completeEmail({
            notificationId: notification.id,
            workerId: leaseOwner,
            status: 'FAILED',
            at: now.toISOString(),
            nextAttemptAt: exhausted
              ? null
              : new Date(now.getTime() + retryDelayMs(notification.emailAttempts)).toISOString(),
            error: error instanceof Error ? error.message.slice(0, 500) : 'DELIVERY_FAILED',
          })
        }
      }),
    )
    return claimed.length
  }
}

export class MemoryNotificationRepository implements NotificationRepository {
  private readonly notifications = new Map<string, Notification>()
  private readonly dedupe = new Map<string, string>()
  private readonly preferences = new Map<string, NotificationPreference>()

  async create(
    notification: Notification,
  ): Promise<{ notification: Notification; created: boolean }> {
    const key = `${notification.userId}:${notification.dedupeKey}`
    const existingId = this.dedupe.get(key)
    if (existingId) {
      const existing = this.notifications.get(existingId)!
      return { notification: structuredClone(existing), created: false }
    }
    this.notifications.set(notification.id, structuredClone(notification))
    this.dedupe.set(key, notification.id)
    return { notification: structuredClone(notification), created: true }
  }

  async get(notificationId: string): Promise<Notification | null> {
    const notification = this.notifications.get(notificationId)
    return notification ? structuredClone(notification) : null
  }

  async listForUser(
    userId: string,
    options: { unreadOnly?: boolean; limit?: number } = {},
  ): Promise<Notification[]> {
    return [...this.notifications.values()]
      .filter(
        (notification) =>
          notification.userId === userId &&
          notification.inAppVisible &&
          (!options.unreadOnly || notification.readAt === null),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(options.limit ?? 50, 100)))
      .map((notification) => structuredClone(notification))
  }

  async unreadCount(userId: string): Promise<number> {
    return [...this.notifications.values()].filter(
      (notification) =>
        notification.userId === userId &&
        notification.inAppVisible &&
        notification.readAt === null,
    ).length
  }

  async markRead(userId: string, notificationId: string, at: string): Promise<boolean> {
    const notification = this.notifications.get(notificationId)
    if (!notification || notification.userId !== userId || !notification.inAppVisible) return false
    notification.readAt ??= at
    return true
  }

  async markAllRead(userId: string, at: string): Promise<number> {
    let count = 0
    for (const notification of this.notifications.values()) {
      if (
        notification.userId === userId &&
        notification.inAppVisible &&
        notification.readAt === null
      ) {
        notification.readAt = at
        count += 1
      }
    }
    return count
  }

  async getPreference(
    userId: string,
    type: NotificationType,
  ): Promise<NotificationPreference | null> {
    return structuredClone(this.preferences.get(`${userId}:${type}`) ?? null)
  }

  async listPreferences(userId: string): Promise<NotificationPreference[]> {
    return [...this.preferences.values()]
      .filter((preference) => preference.userId === userId)
      .map((preference) => structuredClone(preference))
  }

  async savePreference(preference: NotificationPreference): Promise<void> {
    this.preferences.set(`${preference.userId}:${preference.type}`, structuredClone(preference))
  }

  async claimEmailBatch(input: {
    workerId: string
    now: string
    leaseUntil: string
    limit: number
  }): Promise<Notification[]> {
    const candidates = [...this.notifications.values()]
      .filter(
        (notification) =>
          ((notification.emailState === 'PENDING' || notification.emailState === 'FAILED') &&
            notification.emailNextAttemptAt !== null &&
            notification.emailNextAttemptAt <= input.now) ||
          (notification.emailState === 'PROCESSING' &&
            notification.emailLeaseUntil !== null &&
            notification.emailLeaseUntil <= input.now),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, Math.max(1, Math.min(input.limit, 100)))
    return candidates.map((notification) => {
      notification.emailState = 'PROCESSING'
      notification.emailAttempts += 1
      notification.emailLeaseOwner = input.workerId
      notification.emailLeaseUntil = input.leaseUntil
      notification.emailLastError = null
      return structuredClone(notification)
    })
  }

  async completeEmail(input: {
    notificationId: string
    workerId: string
    status: 'SENT' | 'SKIPPED' | 'FAILED'
    at: string
    nextAttemptAt?: string | null
    error?: string | null
  }): Promise<boolean> {
    const notification = this.notifications.get(input.notificationId)
    if (
      !notification ||
      notification.emailState !== 'PROCESSING' ||
      notification.emailLeaseOwner !== input.workerId
    )
      return false
    notification.emailState = input.status
    notification.emailSentAt = input.status === 'SENT' ? input.at : notification.emailSentAt
    notification.emailLastError = input.error ?? null
    notification.emailNextAttemptAt =
      input.status === 'FAILED' ? (input.nextAttemptAt ?? null) : null
    notification.emailLeaseOwner = null
    notification.emailLeaseUntil = null
    return true
  }
}

export type ResendNotificationConfig = {
  apiKey: string
  from: string
  publicAppUrl: string
}

function escapeNotificationHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;')
}

export class ResendNotificationEmailDelivery implements NotificationEmailDelivery {
  constructor(
    private readonly config: ResendNotificationConfig,
    private readonly doFetch: typeof fetch = globalThis.fetch.bind(globalThis),
  ) {}

  async send(message: NotificationEmailMessage): Promise<void> {
    const actionUrl = message.actionUrl
      ? new URL(message.actionUrl, this.config.publicAppUrl).toString()
      : null
    const actionHtml = actionUrl
      ? `<p><a href="${escapeNotificationHtml(actionUrl)}">Открыть AERA</a></p>`
      : ''
    const actionText = actionUrl ? `\n\nОткрыть AERA: ${actionUrl}` : ''
    const response = await this.doFetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
        'idempotency-key': `aera-notification/${message.notificationId}`,
      },
      body: JSON.stringify({
        from: this.config.from,
        to: [message.email],
        subject: message.title,
        html: `<p>Здравствуйте, ${escapeNotificationHtml(message.firstName)}.</p><p>${escapeNotificationHtml(message.body)}</p>${actionHtml}`,
        text: `Здравствуйте, ${message.firstName}.\n\n${message.body}${actionText}`,
        tags: [
          { name: 'category', value: 'product_notification' },
          { name: 'notification_type', value: message.type.toLowerCase() },
        ],
      }),
    })
    if (!response.ok)
      throw new Error(`Notification email delivery failed with status ${response.status}`)
  }
}

export class MemoryNotificationEmailDelivery implements NotificationEmailDelivery {
  readonly messages: NotificationEmailMessage[] = []

  async send(message: NotificationEmailMessage): Promise<void> {
    this.messages.push(structuredClone(message))
  }
}
