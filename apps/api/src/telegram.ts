import { createHmac, timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { TelegramAccount, TelegramStore } from '@aera/db'
import { roleAllows, type WorkspaceRole } from '@aera/domain'
import { enqueueSyncJob, type TenantStore, type WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace, selectHomeKpis } from '@aera/semantic-layer'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import { connectionDto, latestJobs } from './present'
import type { ApiApp } from './app'
import { SUMMARY_BUTTON } from './telegram-experience'
import { telegramMiniAppHtml, telegramWebAppSdk } from './telegram-miniapp'
import {
  answerChanges,
  answerMetric,
  composeInsightList,
  composeSources,
  composeSummary,
  connectionStatusLabel,
  dataState,
  escapeHtml,
  interpretQuestion,
  isBusinessSignal,
  periodLabel,
  presentInsight,
  presentMetric,
  QUESTION_HELP,
  topInsights,
  windowFor,
} from './telegram-text'

export type TelegramRuntimeConfig = {
  botToken: string
  /** `webhook` (default) or `polling` for hosts Telegram cannot reach. */
  updateMode?: 'webhook' | 'polling'
  publicBaseUrl: string
  webhookSecret: string
  adminBootstrapCode?: string
  adminUserIds: readonly string[]
}

type TgUser = {
  id: number
  first_name: string
  last_name?: string
  username?: string
  language_code?: string
}

type TgMessage = {
  message_id: number
  chat: { id: number; type: string }
  from?: TgUser
  text?: string
}

type TgCallback = {
  id: string
  from: TgUser
  message?: TgMessage
  data?: string
}

type TgUpdate = { update_id: number; message?: TgMessage; callback_query?: TgCallback }

type InlineKeyboard = {
  inline_keyboard: Array<Array<{ text: string; callback_data?: string; web_app?: { url: string } }>>
}

export type ValidatedTelegramInit = {
  user: TgUser
  authDate: number
  queryId: string | null
}

const APP_PATH = '/v1/telegram/app'
const MAX_INIT_AGE_SECONDS = 6 * 60 * 60

function safeEqualHex(expectedHex: string, actualHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex) || !/^[a-f0-9]{64}$/i.test(actualHex)) return false
  const expected = Buffer.from(expectedHex, 'hex')
  const actual = Buffer.from(actualHex, 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export function validateTelegramInitData(
  initData: string,
  botToken: string,
  now = new Date(),
): ValidatedTelegramInit {
  if (!initData || initData.length > 8192) throw new Error('TELEGRAM_INIT_INVALID')
  const params = new URLSearchParams(initData)
  const hash = params.get('hash')
  if (!hash) throw new Error('TELEGRAM_INIT_INVALID')
  const pairs: string[] = []
  for (const [key, value] of params.entries()) if (key !== 'hash') pairs.push(`${key}=${value}`)
  pairs.sort()
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const calculated = createHmac('sha256', secret).update(pairs.join('\n')).digest('hex')
  if (!safeEqualHex(hash, calculated)) throw new Error('TELEGRAM_INIT_INVALID')

  const authDate = Number(params.get('auth_date'))
  if (!Number.isInteger(authDate)) throw new Error('TELEGRAM_INIT_INVALID')
  const age = Math.floor(now.getTime() / 1000) - authDate
  if (age < -60 || age > MAX_INIT_AGE_SECONDS) throw new Error('TELEGRAM_INIT_EXPIRED')
  const rawUser = params.get('user')
  if (!rawUser) throw new Error('TELEGRAM_INIT_INVALID')
  const user = JSON.parse(rawUser) as TgUser
  if (!Number.isSafeInteger(user.id) || !user.first_name) throw new Error('TELEGRAM_INIT_INVALID')
  return { user, authDate, queryId: params.get('query_id') }
}

class TelegramBotApi {
  constructor(private readonly token: string) {}

  async call<T = unknown>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
    const response = await fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
    const body = (await response.json()) as { ok: boolean; result?: T; description?: string }
    if (!response.ok || !body.ok)
      throw new Error(`Telegram ${method}: ${body.description ?? response.status}`)
    return body.result as T
  }

  sendMessage(chatId: string | number, text: string, replyMarkup?: InlineKeyboard) {
    return this.call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    })
  }
}

const appUrl = (config: TelegramRuntimeConfig, tab?: string) =>
  `${config.publicBaseUrl}${APP_PATH}${tab ? `?tab=${encodeURIComponent(tab)}` : ''}`

/**
 * One action under a bot message. The reply keyboard already offers the summary and changes;
 * the 'summary', 'insights' and 'sources' callbacks stay supported for older messages.
 */
function mainKeyboard(config: TelegramRuntimeConfig): InlineKeyboard {
  return { inline_keyboard: [[{ text: 'Открыть AERA', web_app: { url: appUrl(config) } }]] }
}

/**
 * Bot answers use rolling windows bounded by the history entitlement. Callers label the answer
 * with the returned `days`, which can be shorter than requested.
 */
async function windowAnalysis(repo: WorkspaceRepository, now: Date, requestedDays: number) {
  const workspace = await repo.getWorkspace()
  const window = windowFor(now, requestedDays, workspace.entitlements.historyDays)
  const analysis = await analyzeWorkspace(repo, {
    period: window.period,
    comparison: window.comparison,
    now,
  })
  return { analysis, days: window.days }
}

/** Windows the Mini App offers; the default matches the chat (7 days). */
const APP_WINDOWS = [7, 30, 90] as const

async function dashboardPayload(
  repo: WorkspaceRepository,
  role: WorkspaceRole,
  now: Date,
  requestedDays: number,
) {
  const workspace = await repo.getWorkspace()
  const history = workspace.entitlements.historyDays
  // Offer only windows the history entitlement covers, so a tapped window is the one analysed.
  const windows = APP_WINDOWS.filter((w) => w <= history)
  const offered = windows.length > 0 ? windows : [Math.max(1, history)]
  const requested = offered.includes(requestedDays) ? requestedDays : offered[0]!
  const { analysis, days: analysed } = await windowAnalysis(repo, now, requested)
  const [records, jobs] = await Promise.all([repo.listRecords(), repo.listSyncJobs()])
  const latest = latestJobs(jobs)
  const currency = analysis.workspace.baseCurrency
  const present = (i: (typeof analysis.insights)[number]) => presentInsight(i, currency)
  // Ranked per kind, so data problems never push business changes out of the list.
  const insights = [
    ...topInsights(analysis.insights.filter(isBusinessSignal), 8).map(present),
    ...topInsights(
      analysis.insights.filter((i) => !isBusinessSignal(i)),
      8,
    ).map(present),
  ]
  const openIssues =
    (analysis.dataQuality.bySeverity.critical ?? 0) + (analysis.dataQuality.bySeverity.high ?? 0)
  return {
    workspace: {
      id: analysis.workspace.id,
      name: analysis.workspace.name,
      role,
      currency: analysis.workspace.baseCurrency,
    },
    period: { days: analysed, requested, label: periodLabel(analysed) },
    windows: offered,
    kpis: selectHomeKpis(analysis.connections).map((key) => presentMetric(key, analysis)),
    insights,
    dataState: dataState(analysis.connections, analysis.insights, openIssues),
    connections: analysis.connections
      .filter((item) => item.health.status !== 'disconnected')
      .map((item) => ({
        ...connectionDto(item, records, now, latest.get(item.id)),
        statusLabel: connectionStatusLabel(item.health.status),
      })),
    generatedAt: now.toISOString(),
  }
}

type TelegramRouteOptions = {
  runtime: IntegrationRuntime
  auth: AuthService
  telegramStore: TelegramStore
  config: TelegramRuntimeConfig
  now?: () => Date
  onSyncEnqueued?: (workspaceId: string) => void
}

export function registerTelegramRoutes(app: ApiApp, options: TelegramRouteOptions) {
  const now = options.now ?? (() => new Date())
  const bot = new TelegramBotApi(options.config.botToken)
  const tenantStore: TenantStore = options.runtime.store
  const configuredAdmins = new Set(options.config.adminUserIds)

  const initFromHeader = (header: string | undefined) => {
    if (!header) throw new Error('TELEGRAM_INIT_MISSING')
    return validateTelegramInitData(header, options.config.botToken, now())
  }

  const resolveAccount = async (telegramUserId: string) => {
    const account = await options.telegramStore.getAccount(telegramUserId)
    if (!account) return undefined
    const memberships = await tenantStore.listMemberships(account.userId)
    let membership = memberships.find((item) => item.workspaceId === account.workspaceId)
    if (!membership && memberships[0]) {
      membership = memberships[0]
      await options.telegramStore.setWorkspace(
        telegramUserId,
        membership.workspaceId,
        now().toISOString(),
      )
    }
    if (!membership) return undefined
    return { account: { ...account, workspaceId: membership.workspaceId }, membership, memberships }
  }

  const isAdmin = (telegramUserId: string, account?: TelegramAccount) =>
    configuredAdmins.has(telegramUserId) || account?.isPlatformAdmin === true

  const requireTelegramAccount = async (header: string | undefined) => {
    const init = initFromHeader(header)
    const resolved = await resolveAccount(String(init.user.id))
    if (!resolved) throw new Error('TELEGRAM_NOT_LINKED')
    await options.telegramStore.upsertAccount({
      ...resolved.account,
      username: init.user.username ?? null,
      firstName: init.user.first_name,
      lastName: init.user.last_name ?? null,
      lastSeenAt: now().toISOString(),
    })
    return { init, ...resolved, admin: isAdmin(String(init.user.id), resolved.account) }
  }

  const sendAdminAlert = async (text: string) => {
    const accounts = await options.telegramStore.listAccounts()
    const recipients = new Set<string>([...configuredAdmins])
    for (const item of accounts) if (item.isPlatformAdmin) recipients.add(item.telegramUserId)
    await Promise.allSettled([...recipients].map((id) => bot.sendMessage(id, text)))
  }

  app.get('/telegram/sdk.js', (c) =>
    c.body(telegramWebAppSdk(), 200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=86400',
      'x-content-type-options': 'nosniff',
    }),
  )

  app.get('/telegram/app', (c) =>
    c.html(telegramMiniAppHtml(), 200, {
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; connect-src 'self'; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'self'",
    }),
  )

  app.get('/telegram/api/state', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      const tgId = String(init.user.id)
      const resolved = await resolveAccount(tgId)
      if (!resolved)
        return c.json({
          linked: false,
          telegram: { firstName: init.user.first_name },
          admin: configuredAdmins.has(tgId),
        })
      const user = await options.auth.store.getUser(resolved.account.userId)
      const workspaces = await Promise.all(
        resolved.memberships.map(async (membership) => ({
          ...(await (await tenantStore.forWorkspace(membership.workspaceId)).getWorkspace()),
          role: membership.role,
        })),
      )
      const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
      return c.json({
        linked: true,
        telegram: { firstName: init.user.first_name, username: init.user.username ?? null },
        user: {
          displayName: user?.displayName ?? init.user.first_name,
          email: user?.email ?? null,
        },
        workspaces: workspaces.map((item) => ({ id: item.id, name: item.name, role: item.role })),
        preferences: {
          notificationsEnabled: resolved.account.notificationsEnabled,
          digestEnabled: resolved.account.digestEnabled,
          criticalAlertsEnabled: resolved.account.criticalAlertsEnabled,
        },
        admin: isAdmin(tgId, resolved.account),
        dashboard: await dashboardPayload(
          repo,
          resolved.membership.role,
          now(),
          Number(c.req.query('days') ?? 7),
        ),
        tickets: await options.telegramStore.listUserTickets(tgId),
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/link', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as {
        email?: string
        password?: string
        workspaceId?: string
      }
      if (!body.email || !body.password) return c.json({ error: 'VALIDATION_FAILED' }, 400)
      const { user, session } = await options.auth.login(
        { email: body.email, password: body.password },
        `telegram-link:${init.user.id}`,
      )
      try {
        const memberships = await tenantStore.listMemberships(user.id)
        const membership = body.workspaceId
          ? memberships.find((item) => item.workspaceId === body.workspaceId)
          : memberships[0]
        if (!membership) return c.json({ error: 'WORKSPACE_NOT_FOUND' }, 404)
        const at = now().toISOString()
        await options.telegramStore.upsertAccount({
          telegramUserId: String(init.user.id),
          workspaceId: membership.workspaceId,
          userId: user.id,
          username: init.user.username ?? null,
          firstName: init.user.first_name,
          lastName: init.user.last_name ?? null,
          notificationsEnabled: true,
          digestEnabled: true,
          criticalAlertsEnabled: true,
          isPlatformAdmin: configuredAdmins.has(String(init.user.id)),
          lastSeenAt: at,
        })
        return c.json({ ok: true })
      } finally {
        await options.auth.logout({
          accessToken: session.accessToken,
          refreshToken: session.refreshToken,
        })
      }
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'LINK_FAILED' }, 401)
    }
  })

  app.post('/telegram/api/workspace', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as { workspaceId?: string }
      const membership = ctx.memberships.find((item) => item.workspaceId === body.workspaceId)
      if (!membership) return c.json({ error: 'WORKSPACE_NOT_FOUND' }, 404)
      await options.telegramStore.setWorkspace(
        String(ctx.init.user.id),
        membership.workspaceId,
        now().toISOString(),
      )
      return c.json({ ok: true })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.patch('/telegram/api/preferences', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as Record<string, unknown>
      const patch: Record<string, boolean> = {}
      for (const key of ['notificationsEnabled', 'digestEnabled', 'criticalAlertsEnabled'])
        if (typeof body[key] === 'boolean') patch[key] = body[key] as boolean
      await options.telegramStore.setPreferences(
        String(ctx.init.user.id),
        patch,
        now().toISOString(),
      )
      return c.json({ ok: true })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/sync/:connectionId', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!roleAllows(ctx.membership.role, 'admin')) return c.json({ error: 'FORBIDDEN' }, 403)
      const repo = await tenantStore.forWorkspace(ctx.membership.workspaceId)
      const connection = await repo.getConnection(c.req.param('connectionId'))
      if (!connection || connection.health.status === 'disconnected')
        return c.json({ error: 'NOT_FOUND' }, 404)
      const at = now().toISOString()
      const { job, created } = await enqueueSyncJob(repo, {
        id: `telegram_${crypto.randomUUID()}`,
        connectionId: connection.id,
        kind: 'incremental',
        at,
      })
      if (created) options.onSyncEnqueued?.(repo.workspaceId)
      return c.json({ ok: true, jobId: job.id, state: job.state })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/support', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      const body = (await c.req.json()) as { subject?: string; message?: string }
      const subject = body.subject?.trim().slice(0, 120) || 'Вопрос по AERA'
      const message = body.message?.trim().slice(0, 4000)
      if (!message) return c.json({ error: 'MESSAGE_REQUIRED' }, 400)
      const ticket = await options.telegramStore.createTicket({
        workspaceId: ctx.membership.workspaceId,
        telegramUserId: String(ctx.init.user.id),
        userId: ctx.account.userId,
        subject,
        message,
        at: now().toISOString(),
      })
      await sendAdminAlert(
        `<b>Новый запрос в поддержку</b>\n${escapeHtml(subject)}\n\n${escapeHtml(message)}\n\n<code>${ticket.id}</code>`,
      )
      return c.json({ ok: true, ticket })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.delete('/telegram/api/link', async (c) => {
    try {
      const init = initFromHeader(c.req.header('x-telegram-init-data'))
      await options.telegramStore.unlink(String(init.user.id))
      return c.body(null, 204)
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.get('/telegram/api/admin', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!ctx.admin) return c.json({ error: 'FORBIDDEN' }, 403)
      const workspaceIds = await tenantStore.listWorkspaceIds()
      const workspaces = await Promise.all(
        workspaceIds.map(async (id) => {
          const repo = await tenantStore.forWorkspace(id)
          const [workspace, connections, issues] = await Promise.all([
            repo.getWorkspace(),
            repo.listConnections(),
            repo.listDataQualityIssues(),
          ])
          return {
            id,
            name: workspace.name,
            connections: connections.filter((x) => x.health.status !== 'disconnected').length,
            degraded: connections.filter((x) =>
              ['degraded', 'action_required', 'rate_limited'].includes(x.health.status),
            ).length,
            qualityIssues: issues.length,
          }
        }),
      )
      const accounts = await options.telegramStore.listAccounts()
      return c.json({
        stats: {
          workspaces: workspaces.length,
          linkedTelegramUsers: accounts.length,
          openTickets: (await options.telegramStore.listOpenTickets()).length,
          degradedConnections: workspaces.reduce((sum, x) => sum + x.degraded, 0),
        },
        workspaces,
        tickets: await options.telegramStore.listOpenTickets(30),
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/admin/broadcast', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!ctx.admin) return c.json({ error: 'FORBIDDEN' }, 403)
      const body = (await c.req.json()) as { message?: string }
      const message = body.message?.trim().slice(0, 3500)
      if (!message) return c.json({ error: 'MESSAGE_REQUIRED' }, 400)
      const accounts = (await options.telegramStore.listAccounts()).filter(
        (x) => x.notificationsEnabled,
      )
      const results = await Promise.allSettled(
        accounts.map((item) =>
          bot.sendMessage(
            item.telegramUserId,
            `<b>AERA</b>\n\n${escapeHtml(message)}`,
            mainKeyboard(options.config),
          ),
        ),
      )
      return c.json({
        ok: true,
        sent: results.filter((x) => x.status === 'fulfilled').length,
        total: accounts.length,
      })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/api/admin/tickets/:ticketId/reply', async (c) => {
    try {
      const ctx = await requireTelegramAccount(c.req.header('x-telegram-init-data'))
      if (!ctx.admin) return c.json({ error: 'FORBIDDEN' }, 403)
      const body = (await c.req.json()) as { message?: string }
      const message = body.message?.trim().slice(0, 3500)
      if (!message) return c.json({ error: 'MESSAGE_REQUIRED' }, 400)
      const ticket = await options.telegramStore.resolveTicket(
        c.req.param('ticketId'),
        message,
        now().toISOString(),
      )
      if (!ticket) return c.json({ error: 'NOT_FOUND' }, 404)
      await bot.sendMessage(
        ticket.telegramUserId,
        `<b>Поддержка AERA ответила</b>\n\n${escapeHtml(message)}`,
        mainKeyboard(options.config),
      )
      return c.json({ ok: true })
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'TELEGRAM_ERROR' }, 401)
    }
  })

  app.post('/telegram/webhook', async (c) => {
    const secret = c.req.header('x-telegram-bot-api-secret-token') ?? ''
    const expected = options.config.webhookSecret
    if (
      secret.length !== expected.length ||
      !timingSafeEqual(Buffer.from(secret), Buffer.from(expected))
    )
      return c.json({ ok: false }, 401)
    const update = (await c.req.json()) as TgUpdate
    try {
      if (update.callback_query) {
        const query = update.callback_query
        await bot.call('answerCallbackQuery', { callback_query_id: query.id })
        const tgId = String(query.from.id)
        const resolved = await resolveAccount(tgId)
        if (!query.message) return c.json({ ok: true })
        if (!resolved) {
          await bot.sendMessage(
            query.message.chat.id,
            'Сначала свяжите аккаунт AERA.',
            mainKeyboard(options.config),
          )
          return c.json({ ok: true })
        }
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        let reply: string | null = null
        if (query.data === 'summary') {
          const { analysis, days } = await windowAnalysis(repo, now(), 7)
          reply = composeSummary(analysis, days)
        } else if (query.data === 'insights')
          reply = composeInsightList((await windowAnalysis(repo, now(), 7)).analysis)
        else if (query.data === 'sources') reply = composeSources(await repo.listConnections())
        if (reply) await bot.sendMessage(query.message.chat.id, reply, mainKeyboard(options.config))
        return c.json({ ok: true })
      }

      const message = update.message
      if (!message?.from || message.chat.type !== 'private') return c.json({ ok: true })
      const tgId = String(message.from.id)
      const text = message.text?.trim() ?? ''
      const resolved = await resolveAccount(tgId)
      const command = text.split(/\s+/, 1)[0]?.split('@')[0]?.toLowerCase()

      if (command === '/claim') {
        const code = text.slice(text.indexOf(' ') + 1).trim()
        if (!resolved) {
          await bot.sendMessage(
            message.chat.id,
            'Сначала свяжите аккаунт через Mini App.',
            mainKeyboard(options.config),
          )
        } else if (
          !options.config.adminBootstrapCode ||
          code !== options.config.adminBootstrapCode
        ) {
          await bot.sendMessage(message.chat.id, 'Код администратора неверный.')
        } else if (
          (await options.telegramStore.countPlatformAdmins()) > 0 &&
          !resolved.account.isPlatformAdmin
        ) {
          await bot.sendMessage(message.chat.id, 'Главный администратор уже назначен.')
        } else {
          await options.telegramStore.setPlatformAdmin(tgId, true, now().toISOString())
          await bot.sendMessage(
            message.chat.id,
            '<b>Режим администратора активирован.</b>\nТеперь вам доступна административная панель.',
            mainKeyboard(options.config),
          )
        }
        return c.json({ ok: true })
      }

      if (command === '/admin') {
        if (!isAdmin(tgId, resolved?.account)) {
          await bot.sendMessage(message.chat.id, 'Эта команда доступна только администратору AERA.')
        } else {
          const ids = await tenantStore.listWorkspaceIds()
          const accounts = await options.telegramStore.listAccounts()
          const tickets = await options.telegramStore.listOpenTickets()
          await bot.sendMessage(
            message.chat.id,
            `<b>AERA Admin</b>\n\nWorkspace: ${ids.length}\nTelegram-клиентов: ${accounts.length}\nОткрытых обращений: ${tickets.length}`,
            {
              inline_keyboard: [
                [{ text: 'Открыть Admin', web_app: { url: appUrl(options.config, 'admin') } }],
              ],
            },
          )
        }
        return c.json({ ok: true })
      }

      if (command === '/reply' && isAdmin(tgId, resolved?.account)) {
        const match = text.match(/^\/reply(?:@\w+)?\s+(tgs_[\w-]+)\s+([\s\S]+)$/i)
        if (!match) await bot.sendMessage(message.chat.id, 'Формат: /reply TICKET_ID текст ответа')
        else {
          const ticket = await options.telegramStore.resolveTicket(
            match[1]!,
            match[2]!,
            now().toISOString(),
          )
          if (!ticket)
            await bot.sendMessage(message.chat.id, 'Обращение не найдено или уже закрыто.')
          else {
            await bot.sendMessage(
              ticket.telegramUserId,
              `<b>Поддержка AERA ответила</b>\n\n${escapeHtml(match[2]!)}`,
              mainKeyboard(options.config),
            )
            await bot.sendMessage(message.chat.id, 'Ответ отправлен клиенту.')
          }
        }
        return c.json({ ok: true })
      }

      if (command === '/broadcast' && isAdmin(tgId, resolved?.account)) {
        const body = text.replace(/^\/broadcast(?:@\w+)?\s*/i, '').trim()
        if (!body) await bot.sendMessage(message.chat.id, 'Формат: /broadcast текст сообщения')
        else {
          const accounts = (await options.telegramStore.listAccounts()).filter(
            (x) => x.notificationsEnabled,
          )
          const results = await Promise.allSettled(
            accounts.map((x) =>
              bot.sendMessage(
                x.telegramUserId,
                `<b>AERA</b>\n\n${escapeHtml(body)}`,
                mainKeyboard(options.config),
              ),
            ),
          )
          await bot.sendMessage(
            message.chat.id,
            `Рассылка завершена: ${results.filter((x) => x.status === 'fulfilled').length}/${accounts.length}.`,
          )
        }
        return c.json({ ok: true })
      }

      if (command === '/start' || command === '/app') {
        const name = escapeHtml(message.from.first_name)
        const body = resolved
          ? `<b>${name}, AERA на связи.</b>\n\nБыстрая аналитика, состояние источников, инсайты и поддержка — прямо в Telegram.`
          : `<b>${name}, добро пожаловать в AERA.</b>\n\nОткройте Mini App и один раз свяжите аккаунт AERA. Пароль после привязки не хранится в Telegram.`
        await bot.sendMessage(message.chat.id, body, mainKeyboard(options.config))
      } else if ((command === '/summary' || text === SUMMARY_BUTTON) && resolved) {
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        const { analysis, days } = await windowAnalysis(repo, now(), 7)
        await bot.sendMessage(
          message.chat.id,
          composeSummary(analysis, days),
          mainKeyboard(options.config),
        )
      } else if (command === '/support') {
        await bot.sendMessage(
          message.chat.id,
          'Опишите вопрос в форме поддержки — обращение сразу увидит администратор AERA.',
          {
            inline_keyboard: [
              [
                {
                  text: 'Написать в поддержку',
                  web_app: { url: appUrl(options.config, 'support') },
                },
              ],
            ],
          },
        )
      } else if (!resolved) {
        await bot.sendMessage(
          message.chat.id,
          'Чтобы пользоваться AERA в Telegram, сначала свяжите аккаунт.',
          mainKeyboard(options.config),
        )
      } else if (text.length === 0 || text.startsWith('/')) {
        // Stickers, photos, voice notes and unknown commands get the menu, not a data query.
        await bot.sendMessage(
          message.chat.id,
          'Откройте AERA или выберите быстрый раздел ниже.',
          mainKeyboard(options.config),
        )
      } else {
        // Plain text is a question about the business. Numbers come from the semantic layer.
        const intent = interpretQuestion(text.slice(0, 500))
        const repo = await tenantStore.forWorkspace(resolved.membership.workspaceId)
        let reply = QUESTION_HELP
        if (intent?.kind === 'sources') reply = composeSources(await repo.listConnections())
        else if (intent) {
          const { analysis, days } = await windowAnalysis(repo, now(), intent.days)
          reply =
            intent.kind === 'changes'
              ? answerChanges(analysis, days)
              : answerMetric(analysis, intent, days)
        }
        await bot.sendMessage(message.chat.id, reply, mainKeyboard(options.config))
      }
    } catch (error) {
      console.error(
        '[telegram] webhook update failed',
        error instanceof Error ? error.message : error,
      )
    }
    return c.json({ ok: true })
  })
}

export async function configureTelegramBot(config: TelegramRuntimeConfig) {
  const bot = new TelegramBotApi(config.botToken)
  const webhookUrl = `${config.publicBaseUrl}/v1/telegram/webhook`
  const me = await bot.call<{ id: number; username?: string }>('getMe')
  await Promise.all([
    bot.call('setMyName', { name: 'AERA' }),
    bot.call('setMyDescription', {
      description:
        'AERA превращает данные CRM и других систем в понятную бизнес-аналитику: показатели, инсайты, качество данных и контроль синхронизации.',
      language_code: 'ru',
    }),
    bot.call('setMyShortDescription', {
      short_description: 'Бизнес-аналитика AERA в Telegram',
      language_code: 'ru',
    }),
    bot.call('setMyCommands', {
      commands: [
        { command: 'start', description: 'Открыть AERA' },
        { command: 'app', description: 'Mini App' },
        { command: 'summary', description: 'Короткая сводка' },
        { command: 'support', description: 'Поддержка' },
      ],
    }),
    bot.call('setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'Открыть AERA', web_app: { url: appUrl(config) } },
    }),
    // In polling mode the poller removes the webhook itself (telegram-polling.ts).
    config.updateMode === 'polling'
      ? Promise.resolve()
      : bot.call('setWebhook', {
          url: webhookUrl,
          secret_token: config.webhookSecret,
          allowed_updates: ['message', 'callback_query'],
          drop_pending_updates: false,
        }),
  ])
  console.warn(
    `[telegram] configured @${me.username ?? me.id} -> ${
      config.updateMode === 'polling' ? 'long polling' : webhookUrl
    }`,
  )
}
