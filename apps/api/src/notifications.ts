import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  AppNotification,
  NotificationDelivery,
  NotificationKind,
  NotificationSettings,
  NotificationStore,
  SealedVapidKeys,
} from '@aera/db'
import {
  noticeDeliveryOutcome,
  resolveWorkspaceFreeze,
  richTextToPlain,
  unknownDelivery,
  type DeliveryResult,
  type NoticeCopyChannel,
  workspaceRoleHasPermission,
  type BillingReader,
  type OnboardingReader,
  type Workspace,
  type WorkspaceMembership,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, isMaterialTrustedActionable, selectHomeKpis } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import type { NoticeChannelAdapter } from './channels'
import { bearer, HttpError, jsonObject, type Env } from './http'
import {
  BUSINESS_SIGNALS,
  composeDigest,
  comparisonLabel,
  insightText,
  windowFor,
  type Lang,
} from './telegram-text'
import { recordValueEvent } from './value-events'
import {
  generateVapidKeys,
  parseSubscription,
  sendWebPush,
  vapidKeysMatch,
  type VapidKeys,
} from './web-push'

const SETTING_FOR: Record<NotificationKind, keyof NotificationSettings> = {
  digest: 'digest',
  signal: 'signals',
  data_problem: 'dataProblems',
  trial: 'trial',
}

const CHANNEL_SETTING: Record<NoticeCopyChannel, keyof NotificationSettings> = {
  max: 'channelMax',
  email: 'channelEmail',
}

export type NotifyInput = {
  userId: string
  workspaceId: string
  kind: NotificationKind
  title: string
  body: string
  link?: string
  dedupKey: string
  urgent?: boolean
}

/**
 * Records a notification in the cabinet feed (once per user and event) and, for a new one,
 * sends it to the user's browsers and copies it to the user's other channels (MAX, email).
 * Each kind and each channel can be switched off per user.
 */
/** How long a claimed retry is held before another sweep may pick it up again. */
const DELIVERY_LEASE_MS = 5 * 60_000

export class NotificationCenter {
  private readonly key: Buffer
  private vapid: Promise<VapidKeys> | null = null
  private channels: readonly NoticeChannelAdapter[] = []
  private hasAccess: ((userId: string, workspaceId: string) => Promise<boolean>) | null = null

  constructor(
    readonly store: NotificationStore,
    keyBase64: string | undefined,
    private readonly now: () => Date = () => new Date(),
    private readonly push: typeof sendWebPush = sendWebPush,
  ) {
    this.key = keyBase64 ? Buffer.from(keyBase64, 'base64') : randomBytes(32)
    if (this.key.length !== 32) throw new Error('Notification key must be 32 bytes')
  }

  private seal(privateKey: string): SealedVapidKeys['privateKey'] {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    cipher.setAAD(Buffer.from('web-push:vapid'))
    const ciphertext = Buffer.concat([cipher.update(privateKey, 'utf8'), cipher.final()])
    return {
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
  }

  private open(sealed: SealedVapidKeys['privateKey']): string {
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(sealed.iv, 'base64'))
    decipher.setAAD(Buffer.from('web-push:vapid'))
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  }

  /** The server's VAPID keys, created on first use and kept (encrypted) in the database. */
  vapidKeys(): Promise<VapidKeys> {
    this.vapid ??= (async () => {
      const stored =
        (await this.store.getVapidKeys()) ??
        (await (() => {
          const fresh = generateVapidKeys()
          return this.store.initVapidKeys(
            { publicKey: fresh.publicKey, privateKey: this.seal(fresh.privateKey) },
            this.now().toISOString(),
          )
        })())
      const keys = { publicKey: stored.publicKey, privateKey: this.open(stored.privateKey) }
      if (!vapidKeysMatch(keys)) throw new Error('Stored VAPID keys do not match')
      return keys
    })().catch((error: unknown) => {
      this.vapid = null
      throw error
    })
    return this.vapid
  }

  async notify(input: NotifyInput): Promise<boolean> {
    const settings = await this.store.getSettings(input.userId)
    if (!settings[SETTING_FOR[input.kind]]) return false
    const at = this.now().toISOString()
    const notification: AppNotification = {
      id: `ntf_${randomUUID()}`,
      userId: input.userId,
      workspaceId: input.workspaceId,
      kind: input.kind,
      title: input.title,
      body: input.body,
      link: input.link ?? null,
      dedupKey: input.dedupKey,
      createdAt: at,
      readAt: null,
    }
    if (!(await this.store.insertNotification(notification))) return false
    await this.pushToUser(
      input.userId,
      {
        title: input.title,
        body: input.body.split('\n').slice(0, 3).join('\n'),
        url: input.link ?? '/account/notifications',
        tag: input.dedupKey,
      },
      input.urgent ? 'high' : 'normal',
    )
    for (const adapter of this.channels)
      if (settings[CHANNEL_SETTING[adapter.channel]]) await this.copy(adapter, notification, 0)
    return true
  }

  /**
   * Channels new notices are copied to; set once the channel clients exist. `hasAccess` tells
   * whether the user is still an active member of the notice's workspace when a copy is retried.
   */
  useChannels(
    adapters: readonly NoticeChannelAdapter[],
    hasAccess?: (userId: string, workspaceId: string) => Promise<boolean>,
  ) {
    this.channels = adapters
    this.hasAccess = hasAccess ?? null
  }

  /** One send of a notice to a channel; its outcome is kept. A failing adapter never throws. */
  private async copy(
    adapter: NoticeChannelAdapter,
    notification: AppNotification,
    attempts: number,
  ) {
    let result: DeliveryResult | null
    try {
      result = await adapter.send(notification.userId, notification.workspaceId, {
        title: notification.title,
        body: notification.body,
        link: notification.link,
      })
    } catch (error) {
      console.error(
        `[notifications] ${adapter.channel} copy failed:`,
        error instanceof Error ? error.message : 'unknown',
      )
      // The message may have left; never send it twice.
      result = unknownDelivery('ADAPTER_ERROR')
    }
    if (!result) {
      // No destination any more (chat unlinked, email unconfirmed). A first send records
      // nothing; a pending retry is closed so it is not picked up forever.
      if (attempts > 0)
        await this.store.saveDelivery(
          this.closed(
            {
              notificationId: notification.id,
              workspaceId: notification.workspaceId,
              channel: adapter.channel,
              status: 'retrying',
              attempts,
              code: null,
              providerMessageId: null,
              nextAttemptAt: null,
              updatedAt: this.now().toISOString(),
            },
            'DESTINATION_GONE',
          ),
        )
      return
    }
    const at = this.now()
    const outcome = noticeDeliveryOutcome(result, attempts + 1, at)
    await this.store.saveDelivery({
      notificationId: notification.id,
      workspaceId: notification.workspaceId,
      channel: adapter.channel,
      attempts: attempts + 1,
      ...outcome,
      updatedAt: at.toISOString(),
    })
  }

  /**
   * Sends copies whose retry is due. Expired `sending` leases are closed as unknown first: a
   * previous process may have delivered them before it stopped, so they must never be resent.
   * Each actual retry is persisted as `sending` immediately before the adapter can transmit it.
   */
  async retryDeliveries(limit = 50): Promise<number> {
    const now = this.now()
    await this.store.abandonUnknownDeliveries(now.toISOString())
    const due = await this.store.claimDeliveries(
      now.toISOString(),
      new Date(now.getTime() + DELIVERY_LEASE_MS).toISOString(),
      limit,
    )
    for (const { delivery, notification } of due) {
      if (
        this.hasAccess &&
        !(await this.hasAccess(notification.userId, notification.workspaceId))
      ) {
        await this.store.saveDelivery(this.closed(delivery, 'ACCESS_REVOKED'))
        continue
      }
      const adapter = this.channels.find((item) => item.channel === delivery.channel)
      const settings = await this.store.getSettings(notification.userId)
      if (!adapter || !settings[CHANNEL_SETTING[delivery.channel]]) {
        await this.store.saveDelivery(this.closed(delivery, 'CHANNEL_OFF'))
        continue
      }
      // The kind of notice switched off since the first attempt stops its queued copies too.
      if (!settings[SETTING_FOR[notification.kind]]) {
        await this.store.saveDelivery(this.closed(delivery, 'KIND_OFF'))
        continue
      }
      const marked = await this.store.markDeliverySending(
        delivery.notificationId,
        delivery.workspaceId,
        delivery.channel,
        this.now().toISOString(),
      )
      if (!marked) continue
      await this.copy(adapter, notification, delivery.attempts)
    }
    return due.length
  }

  private closed(delivery: NotificationDelivery, code: string): NotificationDelivery {
    return {
      ...delivery,
      status: 'failed',
      code,
      nextAttemptAt: null,
      updatedAt: this.now().toISOString(),
    }
  }

  /** Sends to every browser of the user; dropped subscriptions are removed. */
  async pushToUser(
    userId: string,
    payload: { title: string; body: string; url: string; tag?: string },
    urgency: 'normal' | 'high' = 'normal',
  ) {
    const subscriptions = await this.store.listSubscriptions(userId)
    if (!subscriptions.length) return 0
    const keys = await this.vapidKeys()
    let sent = 0
    for (const subscription of subscriptions) {
      const result = await this.push(subscription, payload, {
        keys,
        subject: 'mailto:info@aera-platform.ru',
        now: this.now(),
        urgency,
      })
      if (result === 'gone') await this.store.deleteSubscription(subscription.endpoint)
      if (result === 'sent') {
        sent += 1
        await this.store.markPushDelivered(subscription.endpoint, this.now().toISOString())
      }
    }
    return sent
  }
}

/** Telegram digest HTML as plain text for the feed and push. */
export const plainText = richTextToPlain

function localDateHour(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? ''
  return {
    date: `${get('year')}-${get('month')}-${get('day')}`,
    hour: Number(get('hour')),
    weekday: get('weekday'),
  }
}

const text = {
  ru: {
    digest: (name: string) => `Сводка · ${name}`,
    weekly: (name: string) => `Еженедельная сводка · ${name}`,
    signal: 'AERA заметила изменения',
    dataProblem: 'Проблема с данными',
    dataBody: (issues: number, broken: number) =>
      [
        broken ? `Подключений требуют внимания: ${broken}.` : '',
        issues ? `Ошибок в данных: ${issues}.` : '',
        'Цифры могут быть неполными, пока это не исправлено.',
      ]
        .filter(Boolean)
        .join(' '),
    trialSoon: (days: number) =>
      days <= 1
        ? 'Пробный период заканчивается сегодня'
        : `Пробный период закончится через ${days} ${days < 5 ? 'дня' : 'дней'}`,
    trialSoonBody:
      'Выберите тариф, чтобы данные и синхронизация с CRM не остановились. При оплате за год — скидка 10%.',
    trialEnded: 'Пробный период закончился',
    trialEndedBody:
      'Данные и синхронизация с CRM приостановлены. Выберите тариф — всё продолжит работать с того же места.',
  },
  en: {
    digest: (name: string) => `Summary · ${name}`,
    weekly: (name: string) => `Weekly briefing · ${name}`,
    signal: 'AERA noticed changes',
    dataProblem: 'Data problem',
    dataBody: (issues: number, broken: number) =>
      [
        broken ? `Connections needing attention: ${broken}.` : '',
        issues ? `Data errors: ${issues}.` : '',
        'Numbers may be incomplete until this is fixed.',
      ]
        .filter(Boolean)
        .join(' '),
    trialSoon: (days: number) =>
      days <= 1 ? 'Your trial ends today' : `Your trial ends in ${days} days`,
    trialSoonBody:
      'Choose a plan so your data and CRM sync keep running. Paying for a year takes 10% off.',
    trialEnded: 'Your trial has ended',
    trialEndedBody:
      'Data and CRM sync are paused. Choose a plan and everything continues where it stopped.',
  },
} as const

type TeamRepository = WorkspaceRepository & {
  listTeamMemberships?: () => Promise<WorkspaceMembership[]>
}

/**
 * Cabinet and push notifications for every active member of every workspace — the same events
 * as the Telegram bot (9:00 summary, sharp business changes, data problems) plus trial endings.
 */
type SweepOptions = {
  tenantStore: TenantStore
  center: NotificationCenter
  billing: BillingReader
  onboarding: OnboardingReader
  /**
   * More signals of an active, unfrozen workspace (calls without a deal, clients at risk). Each is
   * recorded once per member and key, for members whose role has the signal's permission.
   */
  extraSignals?: (input: {
    repo: WorkspaceRepository
    workspace: Workspace
    lang: Lang
    at: Date
    isActiveMember: (userId: string) => Promise<boolean>
  }) => Promise<ReadonlyArray<ExtraSignal>>
}

export type ExtraSignal = {
  key: string
  title: string
  body: string
  link: string
  permission?: WorkspacePermission
}

/** One pass over all workspaces; a failing workspace is logged and the pass continues. */
export async function runNotificationSweep(options: SweepOptions, at: Date): Promise<void> {
  const sweepWorkspace = async (workspaceId: string) => {
    const repo = (await options.tenantStore.forWorkspace(workspaceId)) as TeamRepository
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active' || !repo.listTeamMemberships) return
    const members = (await repo.listTeamMemberships()).filter((item) => item.status === 'active')
    if (!members.length) return
    const lang: Lang = workspace.locale?.toLowerCase().startsWith('en') ? 'en' : 'ru'
    const t = text[lang]
    const notifyAll = async (input: Omit<NotifyInput, 'userId' | 'workspaceId'>) => {
      for (const member of members)
        await options.center.notify({ ...input, userId: member.userId, workspaceId })
    }

    const { frozen, access } = await resolveWorkspaceFreeze(workspaceId, {
      billing: options.billing,
      onboarding: options.onboarding,
      now: at,
    })
    if (frozen) {
      await notifyAll({
        kind: 'trial',
        title: t.trialEnded,
        body: t.trialEndedBody,
        link: '/account/billing',
        dedupKey: `trial:ended:${access.effectiveUntil ?? 'none'}`,
        urgent: true,
      })
      return
    }
    // Calendar TrialGrant is historical only: resolveEffectiveAccess never emits TRIAL_GRANT.

    const local = localDateHour(at, workspace.timezone)
    const window = windowFor(at, 7, workspace.entitlements.historyDays)
    const analysis = await analyzeWorkspace(repo, {
      period: window.period,
      comparison: window.comparison,
      now: at,
    })

    for (const insight of analysis.insights.filter(
      (item) => item.severity === 'critical' && BUSINESS_SIGNALS.has(item.type),
    )) {
      await notifyAll({
        kind: 'signal',
        title: t.signal,
        body: insightText(insight, lang),
        link: '/analytics',
        dedupKey: `signal:${insight.type}:${local.date}`,
        urgent: true,
      })
    }

    if (options.extraSignals) {
      const active = new Set(members.map((member) => member.userId))
      // A failing extra source must not stop the data-problem notice and the digest below.
      const signals = await options
        .extraSignals({
          repo,
          workspace,
          lang,
          at,
          isActiveMember: async (userId) => active.has(userId),
        })
        .catch((error: unknown) => {
          console.error(
            '[notifications] extra signals failed:',
            error instanceof Error ? error.message : 'unknown',
          )
          return []
        })
      for (const signal of signals)
        for (const member of members) {
          if (signal.permission && !workspaceRoleHasPermission(member.role, signal.permission))
            continue
          await options.center.notify({
            kind: 'signal',
            title: signal.title,
            body: signal.body,
            link: signal.link,
            dedupKey: signal.key,
            userId: member.userId,
            workspaceId,
          })
        }
    }

    const issues = (await repo.listDataQualityIssues()).filter(
      (issue) => issue.severity === 'critical' || issue.severity === 'high',
    )
    const broken = analysis.connections.filter((connection) =>
      ['action_required', 'rate_limited'].includes(connection.health.status),
    )
    const problemKeys = [
      ...issues.map((issue) => `issue:${issue.id}`),
      ...broken.map((item) => `connection:${item.id}:${item.health.status}`),
    ].sort()
    if (problemKeys.length) {
      // One notification per distinct set of problems: a new or changed problem is reported again.
      const fingerprint = createHash('sha256')
        .update(problemKeys.join('|'))
        .digest('hex')
        .slice(0, 24)
      await notifyAll({
        kind: 'data_problem',
        title: t.dataProblem,
        body: t.dataBody(issues.length, broken.length),
        link: '/connect',
        dedupKey: `data:${fingerprint}`,
      })
    }

    if (local.hour === 9) {
      const digest = plainText(
        composeDigest(
          analysis,
          {
            kpis: selectHomeKpis(analysis.connections),
            periodLabel: comparisonLabel(window.days, lang),
          },
          lang,
        ),
      )
      // The Telegram hint about asking questions does not apply in the cabinet.
      const body = digest
        .split('\n')
        .slice(2)
        .filter((line) => !/^(Можно спросить|You can ask)/.test(line))
        .join('\n')
        .trim()
      await notifyAll({
        kind: 'digest',
        title: t.digest(workspace.name),
        body,
        link: '/account',
        dedupKey: `digest:${local.date}`,
      })
      const weekday = new Intl.DateTimeFormat('en-US', {
        timeZone: workspace.timezone,
        weekday: 'short',
      }).format(at)
      if (weekday === 'Mon') {
        const material = analysis.insights.filter(isMaterialTrustedActionable)
        const executive = material
          .slice(0, 5)
          .map((insight) => insightText(insight, lang))
          .filter(Boolean)
          .join('\n')
        await notifyAll({
          kind: 'digest',
          title: t.weekly(workspace.name),
          body: executive || body,
          link: '/revenue-control',
          dedupKey: `digest:weekly:${local.date}`,
        })
        await repo.appendAudit({
          id: `executive_brief:${local.date}:${workspaceId}`,
          actorId: 'system',
          action: 'executive_brief_generated',
          targetType: 'workspace',
          targetId: workspaceId,
          at: at.toISOString(),
          details: { kind: 'EXECUTIVE_BRIEF', count: material.length },
        })
        await recordValueEvent(repo, {
          actorId: 'system',
          kind: 'EXECUTIVE_BRIEF',
          targetType: 'workspace',
          targetId: workspaceId,
          at,
          details: { count: material.length },
        })
      }
    }
  }

  for (const workspaceId of await options.tenantStore.listWorkspaceIds()) {
    try {
      await sweepWorkspace(workspaceId)
    } catch (error) {
      console.error(
        '[notifications] workspace sweep failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    }
  }
}

export function startAppNotificationScheduler(
  options: SweepOptions & { now?: () => Date; intervalMs?: number },
): () => void {
  const now = options.now ?? (() => new Date())
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      await runNotificationSweep(options, now())
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => void sweep(), options.intervalMs ?? 10 * 60_000)
  timer.unref()
  const first = setTimeout(() => void sweep(), 30_000)
  first.unref()
  // Copies to MAX and email that failed for a moment are retried every minute.
  const retries = setInterval(
    () =>
      void options.center
        .retryDeliveries()
        .catch((error: unknown) =>
          console.error(
            '[notifications] delivery retry failed:',
            error instanceof Error ? error.message : 'unknown',
          ),
        ),
    60_000,
  )
  retries.unref()
  return () => {
    clearInterval(timer)
    clearTimeout(first)
    clearInterval(retries)
  }
}

export function registerNotificationRoutes(
  app: Hono<Env>,
  options: { auth: AuthService; center: NotificationCenter; now?: () => Date },
): void {
  const now = options.now ?? (() => new Date())
  const store = options.center.store
  const user = async (c: Context<Env>) =>
    (await options.auth.resolveAccess(bearer(c.req.header('authorization')))).userId

  app.get('/me/notifications', async (c) => {
    const userId = await user(c)
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 50) || 50))
    const { items, unread } = await store.listNotifications(userId, limit)
    const deliveries = await store.listDeliveries(
      userId,
      items.map((item) => item.id),
    )
    return c.json({
      unread,
      items: items.map(({ userId: _user, dedupKey: _key, ...item }) => ({
        ...item,
        // Where the notice was also sent and how it went; codes stay on the server.
        deliveries: deliveries
          .filter((delivery) => delivery.notificationId === item.id)
          .map((delivery) => ({ channel: delivery.channel, status: delivery.status })),
      })),
    })
  })

  app.post('/me/notifications/read', async (c) => {
    const userId = await user(c)
    const ids = (await jsonObject(c))['ids']
    if (
      ids !== undefined &&
      (!Array.isArray(ids) || ids.length > 200 || ids.some((id) => typeof id !== 'string'))
    )
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { ids: 'INVALID' })
    await store.markRead(userId, (ids as string[] | undefined) ?? null, now().toISOString())
    return c.json({ ok: true })
  })

  app.get('/me/notification-settings', async (c) => c.json(await store.getSettings(await user(c))))

  app.patch('/me/notification-settings', async (c) => {
    const userId = await user(c)
    const body = await jsonObject(c)
    const patch: Partial<NotificationSettings> = {}
    for (const key of [
      'digest',
      'signals',
      'dataProblems',
      'trial',
      'channelMax',
      'channelEmail',
    ] as const) {
      if (body[key] === undefined) continue
      if (typeof body[key] !== 'boolean')
        throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
      patch[key] = body[key]
    }
    return c.json(await store.updateSettings(userId, patch, now().toISOString()))
  })

  app.get('/me/push', async (c) => {
    await user(c)
    return c.json({ publicKey: (await options.center.vapidKeys()).publicKey })
  })

  app.post('/me/push-subscriptions', async (c) => {
    const userId = await user(c)
    const subscription = parseSubscription(await jsonObject(c))
    if (!subscription)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', {
        subscription: 'INVALID',
      })
    const agent =
      (c.req.header('x-aera-user-agent') ?? c.req.header('user-agent') ?? '').slice(0, 300) || null
    await store.saveSubscription(userId, { ...subscription, userAgent: agent }, now().toISOString())
    return c.json({ subscribed: true }, 201)
  })

  app.delete('/me/push-subscriptions', async (c) => {
    const userId = await user(c)
    const endpoint = (await jsonObject(c))['endpoint']
    if (typeof endpoint !== 'string' || endpoint.length > 1024)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { endpoint: 'INVALID' })
    await store.deleteSubscription(endpoint, userId)
    return c.body(null, 204)
  })

  app.post('/me/push-subscriptions/test', async (c) => {
    const userId = await user(c)
    const sent = await options.center.pushToUser(userId, {
      title: 'AERA',
      body: 'Уведомления работают — так будут приходить сводки и важные изменения.',
      url: '/account/notifications',
      tag: 'test',
    })
    return c.json({ sent })
  })
}
