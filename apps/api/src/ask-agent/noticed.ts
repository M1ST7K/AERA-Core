import type {
  AskAeraLocale,
  AskNoticedDigestDto,
  AskNoticedItemDto,
  AskNoticedKind,
} from '@aera/contracts/ask-aera'
import {
  invoiceBalanceMinor,
  isInvoiceOverdue,
  maskContactPiiInText,
  workspaceRoleHasPermission,
  type Invoice,
  type WorkspaceRole,
} from '@aera/domain'
import type { WorkspaceRepository } from '@aera/ingestion'
import { analyzeWorkspace } from '@aera/semantic-layer'
import { loadStaleDeals } from '../stale-deals'
import { escapeHtml, formatValue, windowFor, type Lang } from '../telegram-text'
import type { ExtraAlertProvider } from '../telegram-notifications'
import type { AskLoopbackExecutor } from './executor'

/**
 * «AERA заметила» (ADR-025 step 10): a few deterministic findings for Home and an opt-in daily
 * digest. No model is involved and nothing is charged: each detector reads a figure Core already
 * computes and says what changed. Unknown inputs are skipped, never read as 0, and paid revenue
 * and client debt are separate findings.
 */

export const NOTICED_MAX_ITEMS = 5
export const NOTICED_WINDOW_DAYS = 7
/** A change smaller than this is noise for a week of a small business. */
const REVENUE_DROP = -0.2
const REVENUE_GROWTH = 0.25

/** Each source is null when it is unknown or the person may not read it. */
export type NoticedInputs = {
  revenue: { current: number | null; previous: number | null; currency: string | null } | null
  staleDeals: { count: number; maxIdleDays: number | null; top: string | null } | null
  overdueInvoices: {
    count: number
    /** Sum of balances; null when currencies differ or a balance is unknown. */
    balance: number | null
    currency: string | null
    maxDays: number | null
  } | null
  unansweredChats: { count: number | null } | null
  overdueTasks: { count: number | null } | null
}

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 } as const
/** Within one severity: money first, then the work that is waiting on someone. */
const KIND_ORDER: readonly AskNoticedKind[] = [
  'revenue_drop',
  'overdue_invoices',
  'stale_deals',
  'unanswered_chats',
  'overdue_tasks',
  'revenue_growth',
]

const ru = (locale: AskAeraLocale, a: string, b: string) => (locale === 'ru' ? a : b)

function plural(n: number, one: string, few: string, many: string) {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

const money = (value: number | null, currency: string | null, locale: AskAeraLocale) =>
  value === null
    ? '—'
    : formatValue({ value, unit: 'money', ...(currency ? { currency } : {}) }, locale)

/** Findings ranked by severity, at most one per kind, at most five. */
export function detectNoticed(
  inputs: NoticedInputs,
  options: { locale: AskAeraLocale; day: string },
): AskNoticedItemDto[] {
  const { locale, day } = options
  const items: AskNoticedItemDto[] = []
  const add = (kind: AskNoticedKind, item: Omit<AskNoticedItemDto, 'id' | 'kind'>) =>
    items.push({ id: `${kind}:${day}`, kind, ...item })

  const revenue = inputs.revenue
  if (revenue && revenue.current !== null && revenue.previous !== null && revenue.previous > 0) {
    const change = (revenue.current - revenue.previous) / revenue.previous
    const pct = Math.round(Math.abs(change) * 100)
    const detail = ru(
      locale,
      `Оплачено за ${NOTICED_WINDOW_DAYS} дней ${money(revenue.current, revenue.currency, locale)} против ${money(revenue.previous, revenue.currency, locale)} за ${NOTICED_WINDOW_DAYS} дней до этого.`,
      `Paid in the last ${NOTICED_WINDOW_DAYS} days: ${money(revenue.current, revenue.currency, locale)} vs ${money(revenue.previous, revenue.currency, locale)} the ${NOTICED_WINDOW_DAYS} days before.`,
    )
    if (change <= REVENUE_DROP)
      add('revenue_drop', {
        severity: change <= -0.4 ? 'high' : 'medium',
        title: ru(locale, `Выручка упала на ${pct}%`, `Revenue fell ${pct}%`),
        detail,
        value: revenue.current,
        unit: 'money',
        currency: revenue.currency,
        revenueType: 'VERIFIED_PAID',
        href: '/money',
        question: ru(locale, 'Почему упала выручка за неделю?', 'Why did revenue fall this week?'),
      })
    else if (change >= REVENUE_GROWTH)
      add('revenue_growth', {
        severity: 'low',
        title: ru(locale, `Выручка выросла на ${pct}%`, `Revenue grew ${pct}%`),
        detail,
        value: revenue.current,
        unit: 'money',
        currency: revenue.currency,
        revenueType: 'VERIFIED_PAID',
        href: '/money',
        question: ru(
          locale,
          'За счёт чего выросла выручка за неделю?',
          'What drove revenue up this week?',
        ),
      })
  }

  const stale = inputs.staleDeals
  if (stale && stale.count > 0) {
    const idle = stale.maxIdleDays
    add('stale_deals', {
      severity: stale.count >= 5 || (idle ?? 0) >= 30 ? 'high' : 'medium',
      title: ru(
        locale,
        `${stale.count} ${plural(stale.count, 'сделка зависла', 'сделки зависли', 'сделок зависли')}`,
        `${stale.count} stalled deal${stale.count === 1 ? '' : 's'}`,
      ),
      detail: ru(
        locale,
        `Стоят на этапе дольше нормы${idle !== null ? `, дольше всех — ${idle} дн.` : ''}${stale.top ? ` Например, «${stale.top}».` : ''}`,
        `Stuck in a stage past the limit${idle !== null ? `, the longest ${idle} days` : ''}.${stale.top ? ` For example, “${stale.top}”.` : ''}`,
      ),
      value: stale.count,
      unit: 'count',
      currency: null,
      href: '/records/deals',
      question: ru(
        locale,
        'Какие сделки зависли и что с ними делать?',
        'Which deals are stalled and what should we do?',
      ),
    })
  }

  const invoices = inputs.overdueInvoices
  if (invoices && invoices.count > 0) {
    const days = invoices.maxDays
    add('overdue_invoices', {
      severity: (days ?? 0) >= 30 ? 'high' : 'medium',
      title: ru(
        locale,
        `${invoices.count} ${plural(invoices.count, 'счёт просрочен', 'счёта просрочены', 'счетов просрочены')}`,
        `${invoices.count} overdue invoice${invoices.count === 1 ? '' : 's'}`,
      ),
      detail: ru(
        locale,
        `${invoices.balance === null ? 'Общую сумму не сложить: счета в разных валютах или без суммы' : `Клиенты должны ${money(invoices.balance, invoices.currency, locale)}`}${days !== null ? `, самая долгая просрочка — ${days} дн.` : '.'} Это долг, не выручка.`,
        `${invoices.balance === null ? 'No single total: invoices in several currencies or without an amount' : `Clients owe ${money(invoices.balance, invoices.currency, locale)}`}${days !== null ? `, the oldest ${days} days overdue` : ''}. This is debt, not revenue.`,
      ),
      value: invoices.balance,
      unit: 'money',
      currency: invoices.currency,
      revenueType: 'RECEIVABLE',
      href: '/records/deals',
      question: ru(locale, 'Какие счета просрочены?', 'Which invoices are overdue?'),
    })
  }

  const chats = inputs.unansweredChats?.count ?? null
  if (chats !== null && chats > 0)
    add('unanswered_chats', {
      severity: chats >= 5 ? 'high' : 'medium',
      title: ru(
        locale,
        `${chats} ${plural(chats, 'чат ждёт', 'чата ждут', 'чатов ждут')} ответа`,
        `${chats} chat${chats === 1 ? '' : 's'} awaiting a reply`,
      ),
      detail: ru(
        locale,
        'Клиент написал последним, ответа ещё нет.',
        'The client wrote last and has no reply yet.',
      ),
      value: chats,
      unit: 'count',
      currency: null,
      href: '/sales/chats',
      question: ru(locale, 'На какие чаты мы не ответили?', 'Which chats have we not answered?'),
    })

  const tasks = inputs.overdueTasks?.count ?? null
  if (tasks !== null && tasks > 0)
    add('overdue_tasks', {
      severity: tasks >= 5 ? 'medium' : 'low',
      title: ru(
        locale,
        `${tasks} ${plural(tasks, 'задача просрочена', 'задачи просрочены', 'задач просрочено')}`,
        `${tasks} overdue task${tasks === 1 ? '' : 's'}`,
      ),
      detail: ru(locale, 'Срок прошёл, задачи ещё открыты.', 'Past due and still open.'),
      value: tasks,
      unit: 'count',
      currency: null,
      href: '/work/tasks',
      question: ru(locale, 'Какие задачи просрочены?', 'Which tasks are overdue?'),
    })

  return items
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind),
    )
    .slice(0, NOTICED_MAX_ITEMS)
}

type Raw = Record<string, unknown>
const rec = (value: unknown): Raw =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {}
const rows = (value: unknown): Raw[] => (Array.isArray(value) ? value.map(rec) : [])
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const text = (value: unknown) => (typeof value === 'string' && value ? value : null)

/** One sum in one currency, or null: amounts in different currencies are never added. */
function sameCurrencySum(items: Array<{ amount: number | null; currency: string | null }>) {
  const currency = items[0]?.currency ?? null
  if (items.some((item) => item.amount === null || item.currency !== currency))
    return { balance: null, currency: null }
  return { balance: items.reduce((sum, item) => sum + (item.amount ?? 0), 0), currency }
}

function staleFrom(deals: Raw[]): NoticedInputs['staleDeals'] {
  const idle = deals.map((deal) => num(deal['idleDays'])).filter((d): d is number => d !== null)
  const longest = [...deals].sort((a, b) => (num(b['idleDays']) ?? 0) - (num(a['idleDays']) ?? 0))
  const label = text(longest[0]?.['label'])
  return {
    count: deals.length,
    maxIdleDays: idle.length ? Math.max(...idle) : null,
    top: label ? maskContactPiiInText(label, { email: true, phone: true }) : null,
  }
}

/**
 * Home feed: each input is read through the loopback executor, i.e. the cabinet route as this
 * person, so role, record scope and entitlement apply exactly as on the matching page.
 */
export async function noticedInputsFromExecutor(
  executor: AskLoopbackExecutor,
): Promise<NoticedInputs> {
  const [revenue, stale, reminders, chats, tasks] = await Promise.all([
    executor.call('metrics.values', {
      metricIds: ['a.verified_paid_revenue'],
      period: { days: NOTICED_WINDOW_DAYS },
    }),
    executor.call('deals.stale', {}),
    executor.call('reminders.list', {}),
    executor.call('inbox.list', { attention: 'reply', limit: 1 }),
    executor.call('tasks.list', { overdue: true, limit: 1 }),
  ])
  const ok = (result: { state: string; raw?: unknown }) =>
    result.state === 'ok' ? rec(result.raw) : null

  const revenueRaw = ok(revenue)
  const value = revenueRaw ? rows(revenueRaw['values'])[0] : undefined
  const staleRaw = ok(stale)
  const remindersRaw = ok(reminders)
  const due = remindersRaw ? rows(remindersRaw['due']) : []
  const chatsRaw = ok(chats)
  const tasksRaw = ok(tasks)
  return {
    revenue: value
      ? {
          current: num(value['value']),
          previous: num(value['comparison']),
          currency: text(value['currency']),
        }
      : null,
    staleDeals: staleRaw ? staleFrom(rows(staleRaw['deals'])) : null,
    overdueInvoices: remindersRaw
      ? {
          count: due.length,
          ...sameCurrencySum(
            due.map((item) => ({
              amount: num(item['balanceMinor']),
              currency: text(item['currency']),
            })),
          ),
          maxDays: due.length
            ? Math.max(...due.map((item) => num(item['daysOverdue']) ?? 0))
            : null,
        }
      : null,
    unansweredChats: chatsRaw ? { count: num(rec(chatsRaw['overview'])['needsReply']) } : null,
    overdueTasks: tasksRaw ? { count: num(tasksRaw['total']) } : null,
  }
}

// ── Daily digest (Telegram): opt-in per person, off by default ─────────────────────────────────

export const NOTICED_DIGEST_COLLECTION = 'ask_noticed_digest'
/** The digest goes out once a local day, from this hour until the evening. */
const DIGEST_FROM_HOUR = 9
const DIGEST_UNTIL_HOUR = 21

/**
 * The digest is read on a schedule, without the person's session, from whole-workspace data.
 * Only roles that see the whole workspace get it; a manager's record scope cannot be applied
 * here, so a manager sees the same findings on Home instead.
 */
export function noticedDigestAvailable(role: WorkspaceRole): boolean {
  return role === 'owner' || role === 'admin'
}

export async function readNoticedDigest(
  repo: Pick<WorkspaceRepository, 'getWorkspaceDocument'>,
  userId: string,
): Promise<{ enabled: boolean; lastSentDate: string | null }> {
  const stored = await repo.getWorkspaceDocument(NOTICED_DIGEST_COLLECTION, userId)
  return {
    enabled: stored?.doc['enabled'] === true,
    lastSentDate: text(stored?.doc['lastSentDate']),
  }
}

export async function writeNoticedDigest(
  repo: Pick<WorkspaceRepository, 'workspaceId' | 'getWorkspaceDocument' | 'putWorkspaceDocument'>,
  input: { userId: string; enabled?: boolean; lastSentDate?: string; at: Date },
): Promise<void> {
  const stored = await repo.getWorkspaceDocument(NOTICED_DIGEST_COLLECTION, input.userId)
  const at = input.at.toISOString()
  await repo.putWorkspaceDocument({
    workspaceId: repo.workspaceId,
    collection: NOTICED_DIGEST_COLLECTION,
    id: input.userId,
    doc: {
      ...(stored?.doc ?? {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.lastSentDate !== undefined ? { lastSentDate: input.lastSentDate } : {}),
    },
    createdAt: stored?.createdAt ?? at,
    updatedAt: at,
  })
}

export function noticedDigestDto(
  role: WorkspaceRole,
  setting: { enabled: boolean },
  channels: AskNoticedDigestDto['channels'],
): AskNoticedDigestDto {
  const available = noticedDigestAvailable(role) && channels.length > 0
  return { enabled: available && setting.enabled, available, channels }
}

function localDayHour(at: Date, timeZone: string) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(at)
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value ?? ''
    return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) }
  } catch {
    return { day: at.toISOString().slice(0, 10), hour: at.getUTCHours() }
  }
}

/** Whole-workspace inputs for the digest: paid revenue, stalled deals and overdue invoices. */
export async function noticedInputsFromRepo(input: {
  repo: WorkspaceRepository
  role: WorkspaceRole
  at: Date
  day: string
  historyDays: number
  invoices?: () => Promise<readonly Invoice[]>
}): Promise<NoticedInputs> {
  const { repo, role, at } = input
  const window = windowFor(at, NOTICED_WINDOW_DAYS, input.historyDays)
  const [analysis, stale, invoices] = await Promise.all([
    workspaceRoleHasPermission(role, 'analytics.read')
      ? analyzeWorkspace(repo, { period: window.period, comparison: window.comparison, now: at })
      : null,
    workspaceRoleHasPermission(role, 'sales.read') ? loadStaleDeals(repo, at) : null,
    workspaceRoleHasPermission(role, 'commerce.read') && input.invoices ? input.invoices() : null,
  ])
  const current = analysis?.current.metrics.verified_paid_revenue
  const previous = analysis?.comparison.metrics.verified_paid_revenue
  const overdue = invoices ? invoices.filter((invoice) => isInvoiceOverdue(invoice, input.day)) : []
  const daysOverdue = (invoice: Invoice) =>
    Math.max(
      0,
      Math.round((Date.parse(input.day) - Date.parse(String(invoice.dueDate))) / 86_400_000),
    )
  return {
    revenue:
      current && previous && current.availability !== 'unavailable'
        ? {
            current: current.value,
            previous: previous.availability !== 'unavailable' ? previous.value : null,
            currency: current.currency ?? null,
          }
        : null,
    staleDeals: stale
      ? staleFrom(stale.deals.map((deal) => ({ idleDays: deal.idleDays, label: deal.label })))
      : null,
    overdueInvoices: invoices
      ? {
          count: overdue.length,
          ...sameCurrencySum(
            overdue.map((invoice) => ({
              amount: invoiceBalanceMinor(invoice),
              currency: invoice.currency,
            })),
          ),
          maxDays: overdue.length ? Math.max(...overdue.map(daysOverdue)) : null,
        }
      : null,
    unansweredChats: null,
    overdueTasks: null,
  }
}

export function noticedDigestText(
  workspaceName: string,
  items: readonly AskNoticedItemDto[],
  lang: Lang,
): string {
  const title = lang === 'ru' ? 'AERA заметила' : 'AERA noticed'
  return [
    `<b>${escapeHtml(title)} · ${escapeHtml(workspaceName)}</b>`,
    ...items.map((item) => `• <b>${escapeHtml(item.title)}</b>. ${escapeHtml(item.detail)}`),
  ].join('\n')
}

/**
 * Telegram source for the digest. It returns nothing unless the person turned the digest on,
 * may get whole-workspace data, it is daytime in the workspace and today's digest is not sent.
 * One key per local day: the shared fingerprint sends it once.
 */
export function noticedDigestTelegramAlerts(deps: {
  invoices?: (workspaceId: string) => Promise<readonly Invoice[]>
}): ExtraAlertProvider {
  return async ({ repo, workspace, userId, role, lang, at }) => {
    if (!noticedDigestAvailable(role)) return []
    const setting = await readNoticedDigest(repo, userId)
    if (!setting.enabled) return []
    const { day, hour } = localDayHour(at, workspace.timezone)
    if (hour < DIGEST_FROM_HOUR || hour >= DIGEST_UNTIL_HOUR || setting.lastSentDate === day)
      return []
    const items = detectNoticed(
      await noticedInputsFromRepo({
        repo,
        role,
        at,
        day,
        historyDays: workspace.entitlements.historyDays,
        ...(deps.invoices ? { invoices: () => deps.invoices!(workspace.id) } : {}),
      }),
      { locale: lang === 'ru' ? 'ru' : 'en', day },
    )
    if (items.length === 0) return []
    return [
      {
        keys: [`noticed:${userId}:${day}`],
        compose: () => noticedDigestText(workspace.name, items, lang),
        onDelivered: () => writeNoticedDigest(repo, { userId, lastSentDate: day, at }),
      },
    ]
  }
}
