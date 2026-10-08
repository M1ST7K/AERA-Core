import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { PasswordIdentityProvider } from '@aera/auth'
import {
  createPostgresDb,
  DrizzleAuthStore,
  DrizzleTelegramDeliveryStore,
  DrizzleTelegramStore,
  DrizzleTenantStore,
  type TelegramAccount,
} from '@aera/db'
import { enqueueSyncJob, type WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, defaultPeriods, selectHomeKpis } from '@aera/semantic-layer'
import { TelegramAuthError, validateTelegramInitData, type TelegramWebAppUser } from './telegram-auth'
import { TelegramBotApi, type TelegramMessage } from './telegram-bot-api'

const required = (name: string) => {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

const databaseUrl = required('DATABASE_URL')
const botToken = required('AERA_TELEGRAM_BOT_TOKEN')
const publicUrl = required('AERA_TELEGRAM_PUBLIC_URL').replace(/\/$/, '')
if (!/^https:\/\//.test(publicUrl)) throw new Error('AERA_TELEGRAM_PUBLIC_URL must use HTTPS')
const host = process.env['AERA_TELEGRAM_HOST']?.trim() || '127.0.0.1'
const port = Number(process.env['AERA_TELEGRAM_PORT'] ?? 8790)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('AERA_TELEGRAM_PORT is invalid')
const configuredAdminIds = new Set(
  (process.env['AERA_TELEGRAM_ADMIN_IDS'] ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean),
)

const pg = createPostgresDb(databaseUrl)
const tenantStore = new DrizzleTenantStore(pg.db)
const authStore = new DrizzleAuthStore(pg.db)
const telegramStore = new DrizzleTelegramStore(pg.db)
const deliveryStore = new DrizzleTelegramDeliveryStore(pg.db)
const identity = new PasswordIdentityProvider(authStore)
const bot = new TelegramBotApi(botToken, publicUrl)
const miniApp = await readFile(new URL('./telegram-mini-app.html', import.meta.url), 'utf8')
const startedAt = Date.now()
let shuttingDown = false
let updateOffset = 0

const escapeHtml = (value: unknown) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

const metricName = (key: string) =>
  ({
    verified_paid_revenue: 'Подтверждённая выручка',
    expected_revenue: 'Ожидаемая выручка',
    completed_outcomes: 'Завершено',
    lead_to_completed_rate: 'Конверсия в результат',
    revenue_attribution_coverage: 'Атрибуция выручки',
    avg_verified_revenue_per_completed: 'Средний чек',
    cancellation_rate: 'Отмены',
    new_intents: 'Новые обращения',
  })[key] ?? key

const insightTitle = (type: string, params: Record<string, string | number>) => {
  const percent = params['percent'] ?? ''
  const channel = params['channel'] ?? ''
  return (
    {
      REVENUE_DROP: `Выручка снизилась на ${percent}%`,
      LEAD_TO_OUTCOME_DROP: `Конверсия снизилась на ${percent}%`,
      OUTCOME_COMPLETION_DROP: `Завершение сделок снизилось на ${percent}%`,
      AVERAGE_VALUE_DROP: `Средний чек снизился на ${percent}%`,
      CANCELLATION_SPIKE: `Отмены выросли на ${percent}%`,
      SOURCE_QUALITY_GAP: `Источник ${channel} проседает по качеству`,
      ATTRIBUTION_COVERAGE_LOW: 'Недостаточно данных для уверенной атрибуции',
      CONNECTION_STALE: 'Источник давно не синхронизировался',
      SCHEMA_MAPPING_BROKEN: 'Нарушено сопоставление данных',
      UNMATCHED_PAYMENT_SPIKE: 'Есть несвязанные платежи',
      CROSS_SOURCE_CONFLICT_SPIKE: 'Есть конфликты между источниками',
    } as Record<string, string>
  )[type] ?? type
}

function formatMetric(metric: { value: number | null; unit: string; currency?: string | null }) {
  if (metric.value === null) return '—'
  if (metric.unit === 'money')
    return new Intl.NumberFormat('ru-RU', {
      style: 'currency',
      currency: metric.currency ?? 'RUB',
      maximumFractionDigits: 0,
    }).format(metric.value)
  if (metric.unit === 'ratio') return `${Math.round(metric.value * 100)}%`
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(metric.value)
}

const statusLabel = (status: string) =>
  ({
    healthy: 'в норме',
    degraded: 'есть задержка',
    action_required: 'нужно действие',
    syncing: 'синхронизация',
    rate_limited: 'лимит API',
    disconnected: 'отключено',
  })[status] ?? status

function relativeTime(iso: string | null | undefined) {
  if (!iso) return 'ещё не синхронизировалось'
  const delta = Math.max(0, Date.now() - Date.parse(iso))
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 1) return 'только что'
  if (minutes < 60) return `${minutes} мин назад`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} ч назад`
  return `${Math.floor(hours / 24)} дн назад`
}

async function analysis(repo: WorkspaceRepository) {
  const now = new Date()
  return analyzeWorkspace(repo, { ...defaultPeriods(now, 30), now })
}

async function boundAccount(telegramUserId: string) {
  const account = await telegramStore.getAccount(telegramUserId)
  if (!account) return undefined
  const memberships = await tenantStore.listMemberships(account.userId)
  const membership = memberships.find((m) => m.workspaceId === account.workspaceId)
  if (!membership) return undefined
  return { account, membership, memberships, repo: await tenantStore.forWorkspace(account.workspaceId) }
}

function telegramUserId(user: TelegramWebAppUser) {
  return String(user.id)
}

function verifiedUser(initData: unknown) {
  if (typeof initData !== 'string') throw new TelegramAuthError('INVALID_INIT_DATA')
  return validateTelegramInitData(initData, botToken).user
}

function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  res.end(JSON.stringify(value))
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > 64 * 1024) throw new Error('PAYLOAD_TOO_LARGE')
    chunks.push(buffer)
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('INVALID_BODY')
  return parsed as Record<string, unknown>
}

function preferencePatch(body: Record<string, unknown>) {
  const keys = ['notificationsEnabled', 'digestEnabled', 'criticalAlertsEnabled'] as const
  const patch: Partial<Record<(typeof keys)[number], boolean>> = {}
  for (const key of keys) if (typeof body[key] === 'boolean') patch[key] = body[key] as boolean
  return patch
}

async function miniAppApi(path: string, body: Record<string, unknown>, res: ServerResponse) {
  const user = verifiedUser(body['initData'])
  const tgId = telegramUserId(user)

  if (path === 'link') {
    const email = typeof body['email'] === 'string' ? body['email'].trim() : ''
    const password = typeof body['password'] === 'string' ? body['password'] : ''
    const aeraUser = await identity.authenticate({ email, password })
    if (!aeraUser) return json(res, 401, { message: 'Неверный email или пароль' })
    const memberships = await tenantStore.listMemberships(aeraUser.id)
    if (memberships.length === 0) return json(res, 403, { message: 'У аккаунта пока нет workspace' })
    const accounts = await telegramStore.listAccounts()
    const already = accounts.find((a) => a.userId === aeraUser.id && a.telegramUserId !== tgId)
    if (already) return json(res, 409, { message: 'Этот аккаунт AERA уже привязан к другому Telegram' })
    const previous = await telegramStore.getAccount(tgId)
    const workspaceId =
      previous && memberships.some((m) => m.workspaceId === previous.workspaceId)
        ? previous.workspaceId
        : memberships[0]!.workspaceId
    await telegramStore.upsertAccount({
      telegramUserId: tgId,
      workspaceId,
      userId: aeraUser.id,
      username: user.username ?? null,
      firstName: user.first_name ?? null,
      lastName: user.last_name ?? null,
      notificationsEnabled: previous?.notificationsEnabled ?? true,
      digestEnabled: previous?.digestEnabled ?? true,
      criticalAlertsEnabled: previous?.criticalAlertsEnabled ?? true,
      isPlatformAdmin: previous?.isPlatformAdmin ?? configuredAdminIds.has(tgId),
      lastSeenAt: new Date().toISOString(),
    })
    return json(res, 200, { ok: true })
  }

  const bound = await boundAccount(tgId)
  if (!bound) return json(res, 404, { message: 'Telegram ещё не подключён к AERA' })
  const { account, memberships, repo } = bound
  await telegramStore.setWorkspace(tgId, account.workspaceId, new Date().toISOString())

  if (path === 'me') {
    const aeraUser = await authStore.getUser(account.userId)
    const workspaces = await Promise.all(
      memberships.map(async (m) => ({
        id: m.workspaceId,
        name: (await (await tenantStore.forWorkspace(m.workspaceId)).getWorkspace()).name,
        role: m.role,
      })),
    )
    return json(res, 200, {
      user: {
        displayName: aeraUser?.displayName ?? user.first_name,
        email: aeraUser?.email ?? '',
      },
      workspace: workspaces.find((w) => w.id === account.workspaceId),
      workspaces,
      preferences: {
        notificationsEnabled: account.notificationsEnabled,
        digestEnabled: account.digestEnabled,
        criticalAlertsEnabled: account.criticalAlertsEnabled,
      },
      admin: account.isPlatformAdmin || configuredAdminIds.has(tgId),
    })
  }

  if (path === 'dashboard') {
    const a = await analysis(repo)
    const keys = selectHomeKpis(a.connections)
    const metrics = keys.map((key) => a.current.metrics[key])
    return json(res, 200, {
      workspace: { id: a.workspace.id, name: a.workspace.name },
      currency: a.workspace.baseCurrency,
      greeting: `Главное по ${a.workspace.name}`,
      periodLabel: 'Последние 30 дней',
      generatedLabel: new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(new Date()),
      metrics,
      insights: a.insights.slice(0, 4).map((i) => ({
        type: i.type,
        severity: i.severity,
        params: i.params,
        summary: `Доверие: ${i.trust.toLowerCase()}. Перейдите в ${i.nextView}, чтобы разобрать причины.`,
      })),
    })
  }

  if (path === 'connections') {
    const connections = await repo.listConnections()
    return json(res, 200, {
      connections: connections
        .filter((c) => c.health.status !== 'disconnected')
        .map((c) => ({
          id: c.id,
          name: c.displayName,
          provider: c.providerKey,
          status: c.health.status,
          statusLabel: statusLabel(c.health.status),
          lastSyncLabel: relativeTime(c.health.lastIncrementalSyncAt ?? c.health.lastWebhookAt),
        })),
    })
  }

  if (path === 'quality') {
    const a = await analysis(repo)
    const issues = a.dataQuality.issues
    const critical = issues.filter((i) => i.severity === 'critical').length
    const high = issues.filter((i) => i.severity === 'high').length
    const penalty = Math.min(100, critical * 25 + high * 12 + Math.max(0, issues.length - critical - high) * 3)
    return json(res, 200, { openIssues: issues.length, critical, high, score: 100 - penalty })
  }

  if (path === 'workspace') {
    const workspaceId = typeof body['workspaceId'] === 'string' ? body['workspaceId'] : ''
    if (!memberships.some((m) => m.workspaceId === workspaceId))
      return json(res, 403, { message: 'Нет доступа к этому workspace' })
    await telegramStore.setWorkspace(tgId, workspaceId, new Date().toISOString())
    return json(res, 200, { ok: true })
  }

  if (path === 'preferences') {
    const patch = preferencePatch(body)
    if (Object.keys(patch).length === 0) return json(res, 400, { message: 'Нет настроек для изменения' })
    await telegramStore.setPreferences(tgId, patch, new Date().toISOString())
    return json(res, 200, { ok: true })
  }

  if (path === 'tickets') {
    const tickets = await telegramStore.listUserTickets(tgId)
    return json(res, 200, {
      tickets: tickets.map((t) => ({
        id: t.id,
        subject: t.subject,
        status: t.status,
        statusLabel: t.status === 'resolved' ? 'решено' : 'открыто',
        adminReply: t.adminReply,
        createdLabel: new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'short' }).format(new Date(t.createdAt)),
      })),
    })
  }

  if (path === 'support') {
    const subject = typeof body['subject'] === 'string' ? body['subject'].trim().slice(0, 100) : ''
    const message = typeof body['message'] === 'string' ? body['message'].trim().slice(0, 2000) : ''
    if (subject.length < 3 || message.length < 5) return json(res, 400, { message: 'Заполните тему и сообщение' })
    const ticket = await telegramStore.createTicket({
      workspaceId: account.workspaceId,
      telegramUserId: tgId,
      userId: account.userId,
      subject,
      message,
      at: new Date().toISOString(),
    })
    const admins = (await telegramStore.listAccounts()).filter((a) => a.isPlatformAdmin || configuredAdminIds.has(a.telegramUserId))
    await Promise.allSettled(
      admins.map((admin) =>
        bot.sendMessage(
          admin.telegramUserId,
          `<b>Новое обращение ${escapeHtml(ticket.id)}</b>\n${escapeHtml(subject)}\n\n${escapeHtml(message)}\n\nОтвет: <code>/reply ${escapeHtml(ticket.id)} текст</code>`,
        ),
      ),
    )
    return json(res, 201, { id: ticket.id })
  }

  if (path === 'unlink') {
    await telegramStore.unlink(tgId)
    return json(res, 200, { ok: true })
  }

  return json(res, 404, { message: 'Неизвестная операция' })
}

function dashboardText(a: Awaited<ReturnType<typeof analysis>>) {
  const keys = selectHomeKpis(a.connections)
  const lines = keys.map((key) => {
    const metric = a.current.metrics[key]
    return `• <b>${escapeHtml(metricName(key))}</b>: ${escapeHtml(formatMetric(metric))}`
  })
  return `<b>${escapeHtml(a.workspace.name)} · сводка за 30 дней</b>\n\n${lines.join('\n')}\n\n<i>AERA показывает только метрики, которые поддерживаются подключёнными источниками.</i>`
}

function connectionsText(connections: Awaited<ReturnType<WorkspaceRepository['listConnections']>>) {
  const active = connections.filter((c) => c.health.status !== 'disconnected')
  if (active.length === 0) return '<b>Интеграции</b>\n\nПока нет активных источников.'
  return `<b>Интеграции</b>\n\n${active
    .map((c) => `• ${escapeHtml(c.displayName)} — <b>${escapeHtml(statusLabel(c.health.status))}</b> · ${escapeHtml(relativeTime(c.health.lastIncrementalSyncAt ?? c.health.lastWebhookAt))}`)
    .join('\n')}`
}

async function ensureConfiguredAdmin(account: TelegramAccount | undefined, tgId: string) {
  if (account && configuredAdminIds.has(tgId) && !account.isPlatformAdmin) {
    await telegramStore.setPlatformAdmin(tgId, true, new Date().toISOString())
    return { ...account, isPlatformAdmin: true }
  }
  return account
}

async function processMessage(message: TelegramMessage) {
  if (message.chat.type !== 'private' || !message.from || !message.text) return
  const tgId = String(message.from.id)
  const text = message.text.trim()
  const command = text.split(/\s+/, 1)[0]!.split('@')[0]!.toLowerCase()
  let account = await ensureConfiguredAdmin(await telegramStore.getAccount(tgId), tgId)

  if (command === '/start') {
    const greeting = account
      ? `С возвращением, ${escapeHtml(message.from.first_name)}. AERA подключена и готова.`
      : `Привет, ${escapeHtml(message.from.first_name)}. Я — AERA. Покажу KPI, инсайты, состояние интеграций и предупрежу, если данные требуют внимания.`
    await bot.sendMessage(
      message.chat.id,
      `<b>${greeting}</b>\n\n${account ? 'Откройте приложение или используйте команды ниже.' : 'Нажмите кнопку ниже и один раз войдите в аккаунт AERA.'}`,
      { reply_markup: bot.miniAppKeyboard() },
    )
    return
  }

  if (!account) {
    await bot.sendMessage(message.chat.id, 'Сначала подключите аккаунт AERA через Mini App.', {
      reply_markup: bot.miniAppKeyboard(),
    })
    return
  }

  const bound = await boundAccount(tgId)
  if (!bound) {
    await bot.sendMessage(message.chat.id, 'Привязка устарела. Откройте Mini App и подключите аккаунт заново.', { reply_markup: bot.miniAppKeyboard() })
    return
  }

  if (command === '/dashboard' || command === '/digest') {
    await bot.sendMessage(message.chat.id, dashboardText(await analysis(bound.repo)), { reply_markup: bot.miniAppKeyboard() })
    return
  }
  if (command === '/insights') {
    const a = await analysis(bound.repo)
    const items = a.insights.slice(0, 5)
    const textOut = items.length
      ? `<b>Инсайты AERA</b>\n\n${items.map((i) => `${i.severity === 'critical' ? '🔴' : i.severity === 'warning' ? '🟠' : '⚪️'} ${escapeHtml(insightTitle(i.type, i.params))}`).join('\n')}`
      : '<b>Инсайты AERA</b>\n\nСейчас нет заметных негативных изменений.'
    await bot.sendMessage(message.chat.id, textOut, { reply_markup: bot.miniAppKeyboard() })
    return
  }
  if (command === '/connections') {
    await bot.sendMessage(message.chat.id, connectionsText(await bound.repo.listConnections()), { reply_markup: bot.miniAppKeyboard() })
    return
  }
  if (command === '/quality') {
    const issues = await bound.repo.listDataQualityIssues()
    const critical = issues.filter((i) => i.severity === 'critical').length
    const high = issues.filter((i) => i.severity === 'high').length
    await bot.sendMessage(message.chat.id, `<b>Качество данных</b>\n\nОткрыто: <b>${issues.length}</b>\nКритичных: <b>${critical}</b>\nВысоких: <b>${high}</b>`, { reply_markup: bot.miniAppKeyboard() })
    return
  }
  if (command === '/settings') {
    await bot.sendMessage(
      message.chat.id,
      `<b>Уведомления</b>\n\nВсе: ${account.notificationsEnabled ? 'включены' : 'выключены'}\nДайджест: ${account.digestEnabled ? 'включён' : 'выключен'}\nКритичные алерты: ${account.criticalAlertsEnabled ? 'включены' : 'выключены'}\n\nИзменить настройки можно в Mini App.`,
      { reply_markup: bot.miniAppKeyboard() },
    )
    return
  }
  if (command === '/support') {
    await bot.sendMessage(message.chat.id, 'Откройте раздел «Помощь» в Mini App — обращение сразу попадёт мне как администратору.', { reply_markup: bot.miniAppKeyboard() })
    return
  }
  if (command === '/unlink') {
    await telegramStore.unlink(tgId)
    await bot.sendMessage(message.chat.id, 'Telegram отвязан от AERA. Для повторного подключения откройте Mini App.', { reply_markup: bot.miniAppKeyboard() })
    return
  }
  if (command === '/claim_admin') {
    const owners = bound.memberships.filter((m) => m.role === 'owner')
    const adminCount = await telegramStore.countPlatformAdmins()
    if (owners.length === 0 || (adminCount > 0 && !configuredAdminIds.has(tgId))) {
      await bot.sendMessage(message.chat.id, 'Админ-доступ не выдан.')
      return
    }
    await telegramStore.setPlatformAdmin(tgId, true, new Date().toISOString())
    account = { ...account, isPlatformAdmin: true }
    await bot.sendMessage(message.chat.id, 'Админ-режим AERA активирован. Команда: /admin')
    return
  }

  const isAdmin = account.isPlatformAdmin || configuredAdminIds.has(tgId)
  if (command === '/admin') {
    if (!isAdmin) return void (await bot.sendMessage(message.chat.id, 'Команда доступна только администратору AERA.'))
    const [accounts, workspaceIds, tickets] = await Promise.all([
      telegramStore.listAccounts(),
      tenantStore.listWorkspaceIds(),
      telegramStore.listOpenTickets(),
    ])
    await bot.sendMessage(
      message.chat.id,
      `<b>AERA · Admin</b>\n\nКлиентов в Telegram: <b>${accounts.length}</b>\nWorkspace: <b>${workspaceIds.length}</b>\nОткрытых обращений: <b>${tickets.length}</b>\n\n<code>/broadcast текст</code> — рассылка\n<code>/reply ticket_id текст</code> — ответ\n<code>/sync workspace_id connection_id</code> — синхронизация`,
    )
    return
  }
  if (command === '/broadcast') {
    if (!isAdmin) return void (await bot.sendMessage(message.chat.id, 'Нет доступа.'))
    const broadcast = text.replace(/^\/broadcast(?:@\w+)?\s*/i, '').trim()
    if (!broadcast) return void (await bot.sendMessage(message.chat.id, 'Формат: <code>/broadcast текст сообщения</code>'))
    const accounts = (await telegramStore.listAccounts()).filter((a) => a.notificationsEnabled)
    const results = await Promise.allSettled(accounts.map((a) => bot.sendMessage(a.telegramUserId, `<b>AERA</b>\n\n${escapeHtml(broadcast)}`)))
    const sent = results.filter((r) => r.status === 'fulfilled').length
    await bot.sendMessage(message.chat.id, `Рассылка завершена: <b>${sent}/${accounts.length}</b>.`)
    return
  }
  if (command === '/reply') {
    if (!isAdmin) return void (await bot.sendMessage(message.chat.id, 'Нет доступа.'))
    const match = text.match(/^\/reply(?:@\w+)?\s+(\S+)\s+([\s\S]+)/i)
    if (!match) return void (await bot.sendMessage(message.chat.id, 'Формат: <code>/reply ticket_id текст</code>'))
    const ticket = await telegramStore.resolveTicket(match[1]!, match[2]!.trim().slice(0, 2000), new Date().toISOString())
    if (!ticket) return void (await bot.sendMessage(message.chat.id, 'Открытое обращение не найдено.'))
    await bot.sendMessage(ticket.telegramUserId, `<b>Ответ поддержки AERA</b>\n\n${escapeHtml(ticket.adminReply)}`)
    await bot.sendMessage(message.chat.id, `Ответ отправлен по обращению <code>${escapeHtml(ticket.id)}</code>.`)
    return
  }
  if (command === '/sync') {
    if (!isAdmin) return void (await bot.sendMessage(message.chat.id, 'Нет доступа.'))
    const match = text.match(/^\/sync(?:@\w+)?\s+(\S+)\s+(\S+)/i)
    if (!match) return void (await bot.sendMessage(message.chat.id, 'Формат: <code>/sync workspace_id connection_id</code>'))
    try {
      const repo = await tenantStore.forWorkspace(match[1]!)
      const connection = await repo.getConnection(match[2]!)
      if (!connection) throw new Error('not found')
      const at = new Date().toISOString()
      const result = await enqueueSyncJob(repo, { id: `tg_${randomUUID()}`, connectionId: connection.id, kind: 'incremental', at })
      await repo.appendAudit({ id: randomUUID(), actorId: `telegram-admin:${tgId}`, action: 'manual_sync', targetType: 'connection', targetId: connection.id, at, details: { jobId: result.job.id, channel: 'telegram', coalesced: !result.created } })
      await bot.sendMessage(message.chat.id, `Sync job: <code>${escapeHtml(result.job.id)}</code> · ${escapeHtml(result.job.state)}`)
    } catch {
      await bot.sendMessage(message.chat.id, 'Не удалось поставить синхронизацию в очередь. Проверьте workspace/connection ID.')
    }
    return
  }

  await bot.sendMessage(message.chat.id, 'Откройте AERA или используйте /dashboard, /insights, /connections, /quality, /support.', { reply_markup: bot.miniAppKeyboard() })
}

async function pollingLoop() {
  while (!shuttingDown) {
    try {
      const updates = await bot.getUpdates(updateOffset)
      for (const update of updates) {
        updateOffset = Math.max(updateOffset, update.update_id + 1)
        if (update.message) await processMessage(update.message)
      }
    } catch (error) {
      if (!shuttingDown) {
        console.error('[telegram] polling failed:', error instanceof Error ? error.message : 'unknown')
        await new Promise((resolve) => setTimeout(resolve, 2500))
      }
    }
  }
}

function localDateHour(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) }
}

async function notificationSweep() {
  const accounts = await telegramStore.listAccounts()
  const now = new Date()
  for (const account of accounts) {
    if (!account.notificationsEnabled) continue
    try {
      const repo = await tenantStore.forWorkspace(account.workspaceId)
      const workspace = await repo.getWorkspace()
      const state = await deliveryStore.get(account.telegramUserId)
      if (account.criticalAlertsEnabled) {
        const [issues, connections] = await Promise.all([repo.listDataQualityIssues(), repo.listConnections()])
        const critical = issues.filter((i) => i.severity === 'critical' || i.severity === 'high').map((i) => i.issueKey)
        const broken = connections.filter((c) => ['action_required', 'rate_limited'].includes(c.health.status)).map((c) => `${c.id}:${c.health.status}`)
        const fingerprint = [...critical, ...broken].sort().join('|') || null
        if (fingerprint && fingerprint !== state?.lastAlertFingerprint) {
          await bot.sendMessage(
            account.telegramUserId,
            `<b>⚠️ AERA обнаружила проблему</b>\n\nWorkspace: ${escapeHtml(workspace.name)}\nКритичных/высоких проблем: <b>${critical.length}</b>\nИнтеграций, требующих внимания: <b>${broken.length}</b>\n\nОткройте раздел «Данные» для деталей.`,
            { reply_markup: bot.miniAppKeyboard() },
          )
          await deliveryStore.update(account.telegramUserId, { lastAlertFingerprint: fingerprint }, now.toISOString())
        } else if (!fingerprint && state?.lastAlertFingerprint) {
          await deliveryStore.update(account.telegramUserId, { lastAlertFingerprint: null }, now.toISOString())
        }
      }
      if (account.digestEnabled) {
        const local = localDateHour(now, workspace.timezone)
        if (local.hour === 9 && state?.lastDigestDate !== local.date) {
          await bot.sendMessage(account.telegramUserId, dashboardText(await analysis(repo)), { reply_markup: bot.miniAppKeyboard() })
          await deliveryStore.update(account.telegramUserId, { lastDigestDate: local.date }, now.toISOString())
        }
      }
    } catch (error) {
      console.error('[telegram] notification sweep failed:', error instanceof Error ? error.message : 'unknown')
    }
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    if (req.method === 'GET' && (url.pathname === '/telegram' || url.pathname === '/telegram/')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'none'; script-src 'self' 'unsafe-inline' https://telegram.org; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'self' https://web.telegram.org; base-uri 'none'; form-action 'self'",
      })
      res.end(miniApp)
      return
    }
    if (req.method === 'GET' && url.pathname === '/telegram/health') {
      json(res, 200, { status: 'ok', uptimeSeconds: Math.round((Date.now() - startedAt) / 1000) })
      return
    }
    if (req.method === 'POST' && url.pathname.startsWith('/telegram/api/')) {
      await miniAppApi(url.pathname.slice('/telegram/api/'.length), await readJson(req), res)
      return
    }
    json(res, 404, { message: 'Not found' })
  } catch (error) {
    if (error instanceof TelegramAuthError) {
      json(res, 401, { message: error.code === 'EXPIRED_INIT_DATA' ? 'Сессия Telegram истекла. Откройте Mini App заново.' : 'Не удалось подтвердить Telegram-сессию.' })
      return
    }
    console.error('[telegram] request failed:', error instanceof Error ? error.message : 'unknown')
    json(res, 500, { message: 'Внутренняя ошибка AERA' })
  }
})

await bot.configure()
server.listen(port, host, () => console.warn(`[telegram] Mini App on http://${host}:${port}/telegram`))
void pollingLoop()
setInterval(() => void notificationSweep(), 5 * 60_000).unref()
setTimeout(() => void notificationSweep(), 10_000).unref()

async function shutdown() {
  shuttingDown = true
  server.close()
  await pg.close()
}
process.once('SIGTERM', () => void shutdown())
process.once('SIGINT', () => void shutdown())
