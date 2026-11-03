import type { AuthService } from '@aera/auth'
import {
  aiQuotaWarning,
  FREE_AI_USAGE_PERIOD,
  parseAiUnitPrice,
  summarizeAiSpend,
  workspaceRoleHasPermission,
  type AiQuotaWarning,
  type AiRequestMeter,
  type AiRequestUsage,
  type AiSpendLedger,
  type AiSpendSummary,
  type AiUnitPrices,
  type Workspace,
  type WorkspaceMembership,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import type { NotificationCenter } from './notifications'
import type { ExtraAlert } from './telegram-notifications'
import { escapeHtml, type Lang } from './telegram-text'

const DAY_MS = 86_400_000
const MAX_DAYS = 365

/**
 * The operator's prices for model work, from the provider's price list, in kopecks:
 * AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS, AI_PRICE_LLM_OUTPUT_PER_1K_TOKENS_KOPECKS,
 * AI_PRICE_STT_PER_MINUTE_KOPECKS. Unset prices leave the cost unknown («—»), never zero.
 */
export function aiUnitPricesFromEnv(env: Record<string, string | undefined>): AiUnitPrices {
  return {
    currency: 'RUB',
    llmInputPer1kTokensMinor: parseAiUnitPrice(
      'AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS',
      env['AI_PRICE_LLM_INPUT_PER_1K_TOKENS_KOPECKS'],
    ),
    llmOutputPer1kTokensMinor: parseAiUnitPrice(
      'AI_PRICE_LLM_OUTPUT_PER_1K_TOKENS_KOPECKS',
      env['AI_PRICE_LLM_OUTPUT_PER_1K_TOKENS_KOPECKS'],
    ),
    sttPerMinuteMinor: parseAiUnitPrice(
      'AI_PRICE_STT_PER_MINUTE_KOPECKS',
      env['AI_PRICE_STT_PER_MINUTE_KOPECKS'],
    ),
  }
}

/**
 * Users who run AERA itself (AERA_OPERATOR_USER_IDS, comma-separated). Only they see what model
 * work cost the platform: that is AERA's own purchase price, not something a customer pays.
 */
export function operatorUserIdsFromEnv(env: Record<string, string | undefined>): Set<string> {
  return new Set(
    (env['AERA_OPERATOR_USER_IDS'] ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  )
}

/** Plan managers see volumes and the platform's model cost in kopecks (₽), never provider names. */
function customerSpend(summary: AiSpendSummary) {
  return {
    currency: summary.currency,
    pricesConfigured: summary.pricesConfigured,
    totalCostMinor: summary.totalCostMinor,
    kinds: summary.kinds,
    callAnalysis: summary.callAnalysis,
  }
}

function windowOf(raw: string | undefined, to: Date) {
  const days = raw === undefined ? 30 : Number(raw)
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { days: 'INVALID' })
  return { from: new Date(to.getTime() - days * DAY_MS), to }
}

/**
 * GET /workspaces/:id/ai-usage?days=30 for whoever manages the plan: the period's AI requests,
 * warning, volumes and model cost in kopecks, plus rolling day and 30-day cost windows.
 *
 * GET /operator/ai-spend?days=30 for AERA operators: every workspace's model work and what it
 * cost the platform, including the average cost of one analysed call.
 */
export function registerAiUsageRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    store: TenantStore
    aiRequests?: AiRequestMeter
    spend: AiSpendLedger
    prices: AiUnitPrices
    operators?: ReadonlySet<string>
    now?: () => Date
  },
) {
  const operators = deps.operators ?? new Set<string>()
  const now = deps.now ?? (() => new Date())
  app.get('/workspaces/:workspaceId/ai-usage', async (c) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    const workspaceId = c.req.param('workspaceId')
    const membership = (await deps.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId,
    )
    if (!workspaceId || !membership || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, 'billing.manage'))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        required: 'billing.manage',
      })
    const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    const to = now()
    const { from } = windowOf(c.req.query('days'), to)
    const dayFrom = new Date(to.getTime() - DAY_MS)
    const monthFrom = new Date(to.getTime() - 30 * DAY_MS)
    const of = async (start: Date, end: Date) =>
      customerSpend(
        summarizeAiSpend(
          await deps.spend.totals(workspaceId, start, end),
          deps.prices,
          await deps.spend.callCohort(workspaceId, start, end),
        ),
      )
    const quota = deps.aiRequests ? await deps.aiRequests.getUsage(workspaceId, to) : null
    const spend = await of(from, to)
    const [day, month] = await Promise.all([of(dayFrom, to), of(monthFrom, to)])
    return c.json({
      workspaceId,
      from: from.toISOString(),
      to: to.toISOString(),
      requests: quota,
      warning: quota ? aiQuotaWarning(quota) : null,
      spend,
      cost: {
        currency: spend.currency,
        pricesConfigured: spend.pricesConfigured,
        day,
        month,
      },
    })
  })

  app.get('/operator/ai-spend', async (c) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    c.set('userId', userId)
    // Not found rather than forbidden: the route does not exist for anyone else.
    if (!operators.has(userId)) throw new HttpError(404, 'NOT_FOUND', 'errors.notFound')
    const { from, to } = windowOf(c.req.query('days'), now())
    const workspaces = []
    for (const workspaceId of await deps.store.listWorkspaceIds()) {
      const totals = await deps.spend.totals(workspaceId, from, to)
      if (!totals.length) continue
      const workspace = await (await deps.store.forWorkspace(workspaceId)).getWorkspace()
      workspaces.push({
        workspaceId,
        name: workspace.name,
        spend: summarizeAiSpend(
          totals,
          deps.prices,
          await deps.spend.callCohort(workspaceId, from, to),
        ),
      })
    }
    workspaces.sort((a, b) => (b.spend.totalCostMinor ?? -1) - (a.spend.totalCostMinor ?? -1))
    return c.json({
      from: from.toISOString(),
      to: to.toISOString(),
      pricesConfigured: summarizeAiSpend([], deps.prices).pricesConfigured,
      workspaces,
    })
  })
}

const TEXT = {
  ru: {
    near: 'ИИ-запросы почти закончились',
    reached: 'ИИ-запросы закончились',
    body: (u: AiRequestUsage, w: AiQuotaWarning) =>
      lifetime(u)
        ? w === 'reached'
          ? `Использовано ${u.used} из ${u.limit} бесплатных запросов. Ответы AERA и разбор звонков остановлены. Бесплатные запросы не обновляются: чтобы продолжить, подключите тариф в разделе «Тариф».`
          : `Использовано ${u.used} из ${u.limit} бесплатных запросов, осталось ${u.remaining}. Бесплатные запросы не обновляются: после них понадобится тариф.`
        : w === 'reached'
          ? `Использовано ${u.used} из ${u.limit}. Ответы AERA и разбор звонков остановлены до ${day(u.periodEnd, 'ru')}. Добавьте пакет запросов в разделе «Тариф».`
          : `Использовано ${u.used} из ${u.limit}, осталось ${u.remaining}. Новые запросы начнутся ${day(u.periodEnd, 'ru')}.`,
  },
  en: {
    near: 'AI requests are running out',
    reached: 'AI requests have run out',
    body: (u: AiRequestUsage, w: AiQuotaWarning) =>
      lifetime(u)
        ? w === 'reached'
          ? `${u.used} of ${u.limit} free requests used. AERA answers and call analysis are paused. Free requests do not renew: choose a plan on the Plan page to continue.`
          : `${u.used} of ${u.limit} free requests used, ${u.remaining} left. Free requests do not renew: after them you will need a plan.`
        : w === 'reached'
          ? `${u.used} of ${u.limit} used. AERA answers and call analysis are paused until ${day(u.periodEnd, 'en')}. Add a request pack on the Plan page.`
          : `${u.used} of ${u.limit} used, ${u.remaining} left. New requests start on ${day(u.periodEnd, 'en')}.`,
  },
} as const

/** The free allowance is one lifetime window: it never resets, so no date is promised. */
function lifetime(usage: AiRequestUsage): boolean {
  return usage.periodEnd === FREE_AI_USAGE_PERIOD.end
}

function day(iso: string, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'ru' ? 'ru-RU' : 'en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: 'UTC',
  }).format(new Date(iso))
}

/**
 * Each warning level is sent once per workspace and metering period. The workspace is part of the
 * key because Telegram delivery state is shared by a user across workspaces.
 */
function warningKey(workspaceId: string, usage: AiRequestUsage, warning: AiQuotaWarning): string {
  return `ai-quota:${workspaceId}:${usage.periodStart}:${warning}`
}

export type AiQuotaSignal = {
  key: string
  title: string
  body: string
  link: string
  permission: 'billing.manage'
}

/** Pure warning projection used by both the cabinet scheduler and tests. */
export function aiQuotaSignals(meter: AiRequestMeter) {
  return async (input: {
    workspace: Workspace
    lang: Lang
    at: Date
  }): Promise<AiQuotaSignal[]> => {
    const usage = await meter.getUsage(input.workspace.id, input.at)
    const warning = aiQuotaWarning(usage)
    if (!warning) return []
    const t = TEXT[input.lang]
    return [
      {
        key: warningKey(input.workspace.id, usage, warning),
        title: t[warning],
        body: t.body(usage, warning),
        link: '/account/billing',
        permission: 'billing.manage',
      },
    ]
  }
}

type TeamRepository = WorkspaceRepository & {
  listTeamMemberships?: () => Promise<WorkspaceMembership[]>
}

/**
 * Current cabinet notifications no longer expose the old generic extra-signal hook. Keep quota
 * delivery isolated instead: one durable NotificationCenter record per member, level and period.
 */
export function startAiQuotaNotificationScheduler(options: {
  tenantStore: TenantStore
  center: NotificationCenter
  meter: AiRequestMeter
  isFrozen?: (workspaceId: string) => Promise<boolean>
  now?: () => Date
  intervalMs?: number
}): () => void {
  const now = options.now ?? (() => new Date())
  const project = aiQuotaSignals(options.meter)
  let running = false
  const sweep = async () => {
    if (running) return
    running = true
    try {
      const at = now()
      for (const workspaceId of await options.tenantStore.listWorkspaceIds()) {
        try {
          if (await options.isFrozen?.(workspaceId)) continue
          const repo = (await options.tenantStore.forWorkspace(workspaceId)) as TeamRepository
          const workspace = await repo.getWorkspace()
          if ((workspace.status ?? 'active') !== 'active' || !repo.listTeamMemberships) continue
          const lang: Lang = workspace.locale?.toLowerCase().startsWith('en') ? 'en' : 'ru'
          const [signal] = await project({ workspace, lang, at })
          if (!signal) continue
          for (const member of await repo.listTeamMemberships()) {
            if (
              member.status !== 'active' ||
              !workspaceRoleHasPermission(member.role, signal.permission)
            )
              continue
            await options.center.notify({
              userId: member.userId,
              workspaceId,
              kind: 'signal',
              title: signal.title,
              body: signal.body,
              link: signal.link,
              dedupKey: signal.key,
              urgent: true,
            })
          }
        } catch (error) {
          console.error(
            '[ai-quota] notification workspace failed:',
            error instanceof Error ? error.message : 'unknown',
          )
        }
      }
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

/** The same warning in Telegram, to members who manage the plan. Only counts, nothing else. */
export function aiQuotaTelegramAlerts(meter: AiRequestMeter) {
  return async (input: {
    workspace: Workspace
    role: Parameters<typeof workspaceRoleHasPermission>[0]
    lang: Lang
    at: Date
  }): Promise<ExtraAlert[]> => {
    if (!workspaceRoleHasPermission(input.role, 'billing.manage')) return []
    const usage = await meter.getUsage(input.workspace.id, input.at)
    const warning = aiQuotaWarning(usage)
    if (!warning) return []
    const t = TEXT[input.lang]
    return [
      {
        keys: [warningKey(input.workspace.id, usage, warning)],
        compose: () =>
          `<b>⚠️ ${t[warning]} · ${escapeHtml(input.workspace.name)}</b>\n\n${escapeHtml(t.body(usage, warning))}`,
      },
    ]
  }
}
