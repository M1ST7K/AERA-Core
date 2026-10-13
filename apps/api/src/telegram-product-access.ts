import { timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type { TelegramAccount, TelegramStore } from '@aera/db'
import { workspaceRoleHasPermission, type WorkspaceMembership } from '@aera/domain'
import type { TenantStore } from '@aera/ingestion'
import type { ApiApp } from './app'
import { HttpError } from './http'
import {
  validateTelegramInitData,
  type TelegramRuntimeConfig,
  type ValidatedTelegramInit,
} from './telegram'
import { isChangesButton, isSummaryButton } from './telegram-experience'
import type { Lang } from './telegram-text'

type TelegramProductAccessOptions = {
  auth: AuthService
  tenantStore: TenantStore
  telegramStore: TelegramStore
  config: TelegramRuntimeConfig
  requireProductRead: (workspaceId: string) => Promise<void>
  requireIntegrationWrite: (workspaceId: string) => Promise<void>
  now?: () => Date
}

type ResolvedTelegramAccount = {
  init?: ValidatedTelegramInit
  account: TelegramAccount
  membership: WorkspaceMembership
  memberships: WorkspaceMembership[]
}

type TelegramUpdate = {
  message?: {
    chat?: { id?: number; type?: string }
    from?: { id?: number; language_code?: string }
    text?: string
  }
  callback_query?: {
    id?: string
    data?: string
    from?: { id?: number; language_code?: string }
    message?: { chat?: { id?: number } }
  }
}

const PRODUCT_UNAVAILABLE: Record<Lang, string> = {
  ru: 'Данные AERA сейчас недоступны. Настройки, поддержка и управление аккаунтом остаются доступны.',
  en: 'AERA data is currently unavailable. Settings, support and account management remain available.',
}

function safeSecret(actual: string, expected: string): boolean {
  if (actual.length !== expected.length) return false
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

function commandOf(text: string): string | undefined {
  return text.split(/\s+/, 1)[0]?.split('@')[0]?.toLowerCase()
}

function isProtectedBotMessage(text: string): boolean {
  const command = commandOf(text)
  if (command === '/summary' || isSummaryButton(text) || isChangesButton(text)) return true
  if (text.length === 0 || text.startsWith('/')) return false
  return true
}

function isProtectedCallback(data: string | undefined): boolean {
  return data === 'summary' || data === 'insights' || data === 'sources'
}

async function sendUnavailable(
  config: TelegramRuntimeConfig,
  chatId: string | number,
  lang: Lang,
): Promise<void> {
  await fetch(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: PRODUCT_UNAVAILABLE[lang],
      disable_web_page_preview: true,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined)
}

async function answerCallback(config: TelegramRuntimeConfig, callbackQueryId: string): Promise<void> {
  await fetch(`https://api.telegram.org/bot${config.botToken}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ callback_query_id: callbackQueryId }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined)
}

export function registerTelegramProductAccessGuards(
  app: ApiApp,
  options: TelegramProductAccessOptions,
): void {
  const now = options.now ?? (() => new Date())
  const configuredAdmins = new Set(options.config.adminUserIds)

  const activeMembershipsForUser = async (userId: string): Promise<WorkspaceMembership[]> => {
    const memberships = (await options.tenantStore.listMemberships(userId)).filter(
      (membership) => membership.status === 'active',
    )
    const checked = await Promise.all(
      memberships.map(async (membership) => ({
        membership,
        workspace: await (await options.tenantStore.forWorkspace(membership.workspaceId)).getWorkspace(),
      })),
    )
    return checked
      .filter(({ workspace }) => (workspace.status ?? 'active') === 'active')
      .map(({ membership }) => membership)
  }

  const resolveAccount = async (
    telegramUserId: string,
    init?: ValidatedTelegramInit,
  ): Promise<ResolvedTelegramAccount | undefined> => {
    const account = await options.telegramStore.getAccount(telegramUserId)
    if (!account) return undefined
    const memberships = await activeMembershipsForUser(account.userId)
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
    return {
      ...(init ? { init } : {}),
      account: { ...account, workspaceId: membership.workspaceId },
      membership,
      memberships,
    }
  }

  const resolveInitAccount = async (header: string | undefined) => {
    if (!header) return undefined
    const init = validateTelegramInitData(header, options.config.botToken, now())
    return resolveAccount(String(init.user.id), init)
  }

  const blockedState = async (resolved: ResolvedTelegramAccount) => {
    const telegramUserId = resolved.account.telegramUserId
    const user = await options.auth.store.getUser(resolved.account.userId)
    const workspaces = await Promise.all(
      resolved.memberships.map(async (membership) => ({
        ...(await (await options.tenantStore.forWorkspace(membership.workspaceId)).getWorkspace()),
        role: membership.role,
      })),
    )
    const workspace = workspaces.find((item) => item.id === resolved.membership.workspaceId)!
    const lang = resolved.account.language
    return {
      linked: true,
      language: lang,
      telegram: {
        firstName: resolved.init?.user.first_name ?? resolved.account.firstName ?? '',
        username: resolved.init?.user.username ?? resolved.account.username ?? null,
      },
      user: {
        displayName: user?.displayName ?? resolved.init?.user.first_name ?? resolved.account.firstName,
        email: user?.email ?? null,
      },
      workspaces: workspaces.map((item) => ({ id: item.id, name: item.name, role: item.role })),
      preferences: {
        notificationsEnabled: resolved.account.notificationsEnabled,
        digestEnabled: resolved.account.digestEnabled,
        criticalAlertsEnabled: resolved.account.criticalAlertsEnabled,
        language: lang,
      },
      admin: configuredAdmins.has(telegramUserId) || resolved.account.isPlatformAdmin === true,
      productDataAvailable: false,
      dashboard: {
        workspace: {
          id: workspace.id,
          name: workspace.name,
          role: resolved.membership.role,
          canManageIntegrations: false,
          currency: workspace.baseCurrency,
        },
        period: { days: 0, requested: 7, label: '—' },
        windows: [7],
        kpis: [],
        insights: [],
        dataState: { ok: false, title: PRODUCT_UNAVAILABLE[lang], items: [] },
        connections: [],
        generatedAt: now().toISOString(),
      },
      tickets: await options.telegramStore.listUserTickets(telegramUserId),
    }
  }

  // Mixed endpoint: recovery/account shell stays reachable while protected dashboard data is redacted.
  app.use('/telegram/api/state', async (c, next) => {
    let resolved: ResolvedTelegramAccount | undefined
    try {
      resolved = await resolveInitAccount(c.req.header('x-telegram-init-data'))
    } catch {
      return next()
    }
    if (!resolved) return next()
    if (!workspaceRoleHasPermission(resolved.membership.role, 'analytics.read'))
      return c.json(await blockedState(resolved))
    try {
      await options.requireProductRead(resolved.membership.workspaceId)
      return next()
    } catch {
      return c.json(await blockedState(resolved))
    }
  })

  // Manual Telegram sync keeps tenant/RBAC checks ahead of onboarding-aware commercial writes.
  app.use('/telegram/api/sync/*', async (c, next) => {
    let resolved: ResolvedTelegramAccount | undefined
    try {
      resolved = await resolveInitAccount(c.req.header('x-telegram-init-data'))
    } catch {
      return next()
    }
    if (!resolved || !workspaceRoleHasPermission(resolved.membership.role, 'integrations.manage'))
      return next()
    try {
      await options.requireIntegrationWrite(resolved.membership.workspaceId)
      return next()
    } catch (error) {
      if (error instanceof HttpError) return c.json({ error: error.code }, error.status)
      return c.json({ error: 'ENTITLEMENTS_UNAVAILABLE' }, 503)
    }
  })

  // Bot transport authentication remains first. Only business-data callbacks/messages are gated;
  // /start, /language, /support, admin/support operations and other recovery commands fall through.
  app.use('/telegram/webhook', async (c, next) => {
    const secret = c.req.header('x-telegram-bot-api-secret-token') ?? ''
    if (!safeSecret(secret, options.config.webhookSecret)) return next()

    const update = (await c.req.raw.clone().json().catch(() => null)) as TelegramUpdate | null
    if (!update) return next()

    let telegramUserId: string | undefined
    let chatId: string | number | undefined
    let callbackId: string | undefined
    let protectedRead = false

    if (update.callback_query) {
      const query = update.callback_query
      if (query.from?.id !== undefined) telegramUserId = String(query.from.id)
      chatId = query.message?.chat?.id
      callbackId = query.id
      protectedRead = isProtectedCallback(query.data)
    } else if (update.message?.from?.id !== undefined && update.message.chat?.type === 'private') {
      telegramUserId = String(update.message.from.id)
      chatId = update.message.chat.id
      protectedRead = isProtectedBotMessage(update.message.text?.trim() ?? '')
    }

    if (!protectedRead || !telegramUserId || chatId === undefined) return next()

    const resolved = await resolveAccount(telegramUserId)
    if (!resolved) return next()

    const lang = resolved.account.language
    if (!workspaceRoleHasPermission(resolved.membership.role, 'analytics.read')) {
      if (callbackId) await answerCallback(options.config, callbackId)
      await sendUnavailable(options.config, chatId, lang)
      return c.json({ ok: true })
    }

    try {
      await options.requireProductRead(resolved.membership.workspaceId)
      return next()
    } catch {
      if (callbackId) await answerCallback(options.config, callbackId)
      await sendUnavailable(options.config, chatId, lang)
      return c.json({ ok: true })
    }
  })
}
