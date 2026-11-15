import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { dealCycleDigest } from './deal-cycle'
import type { AuthService } from '@aera/auth'
import type {
  AppNotification,
  NotificationKind,
  NotificationSettings,
  NotificationStore,
  SealedVapidKeys,
} from '@aera/db'
import {
  resolveWorkspaceFreeze,
  type BillingReader,
  type OnboardingReader,
  type WorkspaceMembership,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, isMaterialTrustedActionable, selectHomeKpis } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, jsonObject, type Env } from './http'
import {
  BUSINESS_SIGNALS,
  composeDigest,
  comparisonLabel,
  insightText,
  signalAlertKey,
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
  task_reminder: 'taskReminders',
  mention: 'mentions',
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
 * sends it to the user's browsers. Each kind can be switched off per user.
 */
export class NotificationCenter {
  private readonly key: Buffer
  private vapid: Promise<VapidKeys> | null = null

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
    return true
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
export function plainText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .split('\n')
    .map((line) => line.trim())
    .filter((line, index, lines) => line || (index > 0 && lines[index - 1]))
    .join('\n')
    .trim()
}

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
    trialSoon: (hours: number) =>
      hours <= 24
        ? 'Пробный период заканчивается в течение суток'
        : 'Пробный период заканчивается через 2 дня',
    trialSoonBody:
      'Бесплатный доступ на 7 суток заканчивается. Выберите тариф, чтобы данные и синхронизация с CRM не остановились. Списания без вашего согласия нет.',
    trialEnded: 'Пробный период закончился',
    trialEndedBody:
      'Бесплатный доступ на 7 суток закончился. Данные закрыты до оплаты. Счёта и долга нет — оплата только по вашему согласию.',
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
    trialSoon: (hours: number) =>
      hours <= 24 ? 'Your trial ends within 24 hours' : 'Your trial ends in 2 days',
    trialSoonBody:
      'The 7-day free access is ending. Choose a plan so data and CRM sync keep running. Nothing is charged without your consent.',
    trialEnded: 'Your trial has ended',
    trialEndedBody:
      'The 7-day free access has ended. Data is closed until you pay. There is no invoice or debt — charge only with your consent.',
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
    if (access.reason === 'TRIAL_ACTIVE' && access.effectiveUntil) {
      const remainingMs = Date.parse(access.effectiveUntil) - at.getTime()
      if (Number.isFinite(remainingMs) && remainingMs > 0 && remainingMs <= 48 * 3_600_000) {
        const hours = remainingMs <= 24 * 3_600_000 ? 24 : 48
        await notifyAll({
          kind: 'trial',
          title: t.trialSoon(hours),
          body: t.trialSoonBody,
          link: '/account/billing',
          dedupKey: `trial:${workspaceId}:TRIAL_ENDING:${hours}h:${access.effectiveUntil}`,
          urgent: hours === 24,
        })
      }
    }
    if (frozen) {
      await notifyAll({
        kind: 'trial',
        title: t.trialEnded,
        body: t.trialEndedBody,
        link: '/account/billing',
        dedupKey: `trial:${workspaceId}:TRIAL_EXPIRED:${access.effectiveUntil ?? 'none'}`,
        urgent: true,
      })
      return
    }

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
        dedupKey: signalAlertKey(insight, local.date),
        urgent: true,
      })
    }

    // Do not re-notify about diagnostics belonging to disconnected providers.
    // The persisted rows are history; only currently readable sources are actionable.
    const activeIds = new Set(analysis.connections.map((connection) => connection.id))
    const issues = (await repo.listDataQualityIssues()).filter(
      (issue) =>
        (!issue.connectionId || activeIds.has(issue.connectionId)) &&
        (issue.severity === 'critical' || issue.severity === 'high'),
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
            extraLines: [await dealCycleDigest(repo, at, lang)],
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
  return () => {
    clearInterval(timer)
    clearTimeout(first)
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
    return c.json({
      unread,
      items: items.map(({ userId: _user, dedupKey: _key, ...item }) => item),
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
      'taskReminders',
      'mentions',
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
