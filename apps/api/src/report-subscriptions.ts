import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import type {
  MaxAccount,
  NativeRecordsStore,
  ReportSubscriptionStore,
  TelegramAccount,
} from '@aera/db'
import type {
  ReportDeliveryDto,
  ReportSliceOptionDto,
  ReportSlicesDto,
  ReportSubscriptionDetailDto,
  ReportSubscriptionDto,
  ReportSubscriptionsDto,
} from '@aera/contracts'
import {
  CALL_ANALYSIS_SLICE_ID,
  acceptedDelivery,
  latestDueSlot,
  NativeRecordFailure,
  nextReportSlot,
  parseReportSubscriptionInput,
  reportAnalysisWindow,
  REPORT_DELIVERY_CHANNELS,
  REPORT_LIMITS,
  reportRetryDelayMs,
  rejectedDelivery,
  retryableDelivery,
  unknownDelivery,
  workspaceRoleHasPermission,
  type AuditAction,
  type DeliveryResult,
  type MetricResult,
  type NativeObject,
  type ReportDelivery,
  type ReportDeliveryChannel,
  type ReportDeliveryError,
  type ReportInvalidReason,
  type ReportSliceType,
  type ReportSubscription,
  type ReportSubscriptionInput,
  type WorkspacePermission,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import { METRIC_KEYS, type MetricKey } from '@aera/metrics'
import { analyzeWorkspace, type WorkspaceAnalysis } from '@aera/semantic-layer'
import type { Context, Hono } from 'hono'
import type { CallAnalysisStats } from './call-analysis'
import { metricReportSource, REPORT_COLLECTION } from './metric-catalog-routes'
import { MailAddressError, SmtpReplyError, SmtpUnconfirmedDeliveryError } from './email'
import { bearer, HttpError, type Env, type HttpStatus } from './http'
import type { SalesMail } from './sales-routes'
import { escapeHtml, metricLine, type Lang } from './telegram-text'

export const REPORT_VIEW_METRICS = [
  'new_intents',
  'completed_outcomes',
  'lead_to_completed_rate',
  'expected_revenue',
  'verified_paid_revenue',
  'revenue_attribution_coverage',
] as const satisfies readonly MetricKey[]

const DAY_MS = 86_400_000

export type ResolvedSlice =
  | {
      ok: true
      type: ReportSliceType
      id: string
      name: string
      periodDays: number | null
      metricKeys: MetricKey[]
      filters: WorkspaceAnalysisFilters | null
      nativeObject: NativeObject | null
    }
  | { ok: false; reason: ReportInvalidReason }

type WorkspaceAnalysisFilters = NonNullable<Parameters<typeof analyzeWorkspace>[1]['filters']>

export type TelegramSendResult =
  { ok: true; messageId: string } | { ok: false; kind: 'retryable' | 'rejected' | 'unknown' }

export type TelegramReportSender = (input: {
  chatId: string
  text: string
}) => Promise<TelegramSendResult>

type ReportSender = (input: { chatId: string; text: string }) => Promise<DeliveryResult>

type TelegramReportChannel = {
  accounts: { getAccountByUserId(userId: string): Promise<TelegramAccount | undefined> }
  send: TelegramReportSender
}

type MaxReportChannel = {
  accounts: { getAccountByUserId(userId: string): Promise<MaxAccount | null> }
  send: ReportSender
}

type EmailReportChannel = {
  users: {
    getUser(
      userId: string,
    ): Promise<
      { email: string; emailVerifiedAt?: string | null; disabledAt?: string | null } | undefined
    >
  }
  mail: SalesMail
  from: string
}

export type ReportDeps = {
  store: ReportSubscriptionStore
  tenants: TenantStore
  nativeRecords?: NativeRecordsStore
  /** Counts only; transcript text and quotes stay in AERA. */
  callStats?: (workspaceId: string, from: Date, to: Date) => Promise<CallAnalysisStats>
  telegram?: TelegramReportChannel
  max?: MaxReportChannel
  /** Customer reports are wired only to the Russian SMTP transport in production. */
  email?: EmailReportChannel
  isFrozen?: (workspaceId: string) => Promise<boolean>
  isUserActive?: (userId: string) => Promise<boolean>
  now?: () => Date
  newId?: () => string
}

type CallStatsProvider = NonNullable<ReportDeps['callStats']>
let configuredCallStats: CallStatsProvider | undefined

/**
 * Production call analysis is composed in server.ts after bootstrap has created the durable
 * report scheduler. The scheduler resolves this provider at execution time, so we can add the
 * call-analysis slice without duplicating or replacing any existing report scheduler.
 */
export function configureCallAnalysisReportStats(provider: CallStatsProvider | undefined): void {
  configuredCallStats = provider
}

function callStatsProvider(deps: Pick<ReportDeps, 'callStats'>): CallStatsProvider | undefined {
  return deps.callStats ?? configuredCallStats
}

const SLICE_PERMISSION: Record<ReportSliceType, WorkspacePermission> = {
  analytics_view: 'analytics.read',
  saved_dataset: 'analytics.read',
  native_saved_view: 'records.read',
  call_analysis: 'records.read',
  metric_report: 'analytics.read',
}

const CALL_SLICE_NAME = { ru: 'Разбор звонков', en: 'Call analysis' } as const

export async function resolveReportSlice(
  deps: Pick<ReportDeps, 'nativeRecords' | 'now' | 'callStats'>,
  repo: WorkspaceRepository,
  sliceType: ReportSliceType,
  sliceId: string,
  viewerUserId: string,
): Promise<ResolvedSlice> {
  if (sliceType === 'call_analysis') {
    if (!callStatsProvider(deps)) return { ok: false, reason: 'SLICE_UNSUPPORTED' }
    if (sliceId !== CALL_ANALYSIS_SLICE_ID) return { ok: false, reason: 'SLICE_DELETED' }
    return {
      ok: true,
      type: sliceType,
      id: CALL_ANALYSIS_SLICE_ID,
      name: CALL_SLICE_NAME.ru,
      periodDays: null,
      metricKeys: [],
      filters: null,
      nativeObject: null,
    }
  }
  if (sliceType === 'metric_report') {
    const source = metricReportSource()
    if (!source) return { ok: false, reason: 'SLICE_UNSUPPORTED' }
    const report = await source.resolve(repo, sliceId, viewerUserId)
    if (report === 'deleted') return { ok: false, reason: 'SLICE_DELETED' }
    if (report === 'forbidden') return { ok: false, reason: 'SLICE_FORBIDDEN' }
    return {
      ok: true,
      type: sliceType,
      id: sliceId,
      name: report.name,
      periodDays: report.days,
      metricKeys: [],
      filters: null,
      nativeObject: null,
    }
  }
  if (sliceType === 'analytics_view') {
    const view = await repo.getAnalyticsView(sliceId)
    if (!view) return { ok: false, reason: 'SLICE_DELETED' }
    if (view.visibility === 'personal' && view.ownerUserId !== viewerUserId)
      return { ok: false, reason: 'SLICE_FORBIDDEN' }
    const { connectionId, channel, funnelKey, ownerId, teamId } = view.state
    const active = Boolean(connectionId || channel || funnelKey || ownerId || teamId)
    return {
      ok: true,
      type: sliceType,
      id: view.id,
      name: view.name,
      periodDays: view.state.periodDays,
      metricKeys: [...REPORT_VIEW_METRICS],
      filters: active ? { connectionId, channel, funnelKey, ownerId, teamId } : null,
      nativeObject: null,
    }
  }
  if (sliceType === 'saved_dataset') {
    const dataset = await repo.getDataset(sliceId)
    if (!dataset) return { ok: false, reason: 'SLICE_DELETED' }
    if (dataset.source.kind !== 'metrics') return { ok: false, reason: 'SLICE_UNSUPPORTED' }
    const known = new Set<string>(METRIC_KEYS)
    return {
      ok: true,
      type: sliceType,
      id: dataset.id,
      name: dataset.name,
      periodDays: null,
      metricKeys: dataset.source.keys.filter((key): key is MetricKey => known.has(key)),
      filters: null,
      nativeObject: null,
    }
  }
  if (!deps.nativeRecords) return { ok: false, reason: 'SLICE_UNSUPPORTED' }
  try {
    const result = await deps.nativeRecords.run(
      repo.workspaceId,
      { type: 'views', op: 'get', id: sliceId },
      nativeContext(deps, viewerUserId),
    )
    const body = result.body as { id?: string; name?: string; targetObject?: NativeObject }
    if (result.status !== 200 || !body.id || !body.targetObject)
      return { ok: false, reason: 'SLICE_DELETED' }
    return {
      ok: true,
      type: sliceType,
      id: body.id,
      name: body.name ?? body.id,
      periodDays: null,
      metricKeys: [],
      filters: null,
      nativeObject: body.targetObject,
    }
  } catch (error) {
    if (error instanceof NativeRecordFailure && error.kind === 'not_found')
      return { ok: false, reason: 'SLICE_DELETED' }
    throw error
  }
}

function nativeContext(deps: Pick<ReportDeps, 'now'>, actorId: string) {
  return {
    now: (deps.now ?? (() => new Date()))().toISOString(),
    actorId,
    origin: 'system' as const,
    confirmed: false,
    correlationId: null,
    idempotencyKey: null,
    route: 'report-subscriptions',
    bodyHash: '',
    activeMemberIds: [],
    allocateId: (prefix: string) => `${prefix}_${randomUUID()}`,
  }
}

async function countNativeView(
  deps: Pick<ReportDeps, 'nativeRecords' | 'now'>,
  workspaceId: string,
  slice: Extract<ResolvedSlice, { ok: true }>,
  actorId: string,
): Promise<number | null> {
  if (!deps.nativeRecords || !slice.nativeObject) return null
  let cursor: string | null = null
  let count = 0
  do {
    const result = await deps.nativeRecords.run(
      workspaceId,
      {
        type: 'list',
        object: slice.nativeObject,
        query: {
          limit: 100,
          cursor,
          sort: null,
          q: '',
          ownerId: null,
          pipelineId: null,
          stageId: null,
          companyId: null,
          contactId: null,
          tag: null,
          archived: null,
          deleted: false,
          viewId: slice.id,
        },
      },
      nativeContext(deps, actorId),
    )
    if (result.kind !== 'list') return null
    count += result.body.items.length
    cursor = result.body.page.nextCursor
    if (count > REPORT_LIMITS.nativeCountLimit) return null
  } while (cursor)
  return count
}

const pick = (lang: Lang, ru: string, en: string) => (lang === 'en' ? en : ru)

function formatDate(iso: string, timeZone: string, lang: Lang) {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'ru-RU', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso))
}

function truncate(text: string): string {
  if (text.length <= REPORT_LIMITS.payloadChars) return text
  const lines = text.split('\n')
  const out: string[] = []
  let length = 0
  for (const line of lines) {
    if (length + line.length + 1 > REPORT_LIMITS.payloadChars - 40) break
    out.push(line)
    length += line.length + 1
  }
  return [...out, '…'].join('\n')
}

export type RenderedReport = { text: string }

function callReportLines(stats: CallAnalysisStats, lang: Lang): string[] {
  const t = (ru: string, en: string) => escapeHtml(pick(lang, ru, en))
  if (stats.received === 0 && stats.analyzed === 0 && stats.failed === 0 && stats.empty === 0)
    return [
      `<i>${t('За период звонков на разбор не было.', 'No calls were sent for analysis in the period.')}</i>`,
    ]
  const lines = [
    `${t('Разобрано звонков', 'Calls analysed')}: <b>${stats.analyzed}</b>`,
    `${t('Поступило на разбор', 'Received for analysis')}: ${stats.received}`,
  ]
  if (stats.queued) lines.push(`${t('Ещё в очереди', 'Still in the queue')}: ${stats.queued}`)
  if (stats.failed)
    lines.push(`${t('Не удалось разобрать', 'Could not be analysed')}: ${stats.failed}`)
  if (stats.emptyShare === null)
    lines.push(`${t('Доля пустых до распознавания', 'Empty share before recognition')}: —`)
  else
    lines.push(
      `${t('Доля пустых до распознавания', 'Empty share before recognition')}: ${Math.round(stats.emptyShare * 100)}% (${stats.empty})`,
    )
  if (stats.analyzed) {
    const lead = stats.leadClasses
    lines.push(
      '',
      `<b>${t('Лиды', 'Leads')}</b>: ${t('горячие', 'hot')} ${lead.hot}, ${t('тёплые', 'warm')} ${lead.warm}, ${t('холодные', 'cold')} ${lead.cold}, ${t('не лиды', 'not leads')} ${lead.not_a_lead}, ${t('не ясно', 'unclear')} ${lead.unknown}`,
      `<b>${t('Итог звонка', 'Call outcome')}</b>: ${t('договорились', 'won')} ${stats.outcomes.won}, ${t('отказ', 'lost')} ${stats.outcomes.lost}, ${t('нужен следующий шаг', 'follow-up')} ${stats.outcomes.follow_up}, ${t('не ясно', 'unclear')} ${stats.outcomes.unknown}`,
      `${t('Со следующим шагом', 'With a next step')}: ${stats.withNextStep}`,
      '',
      `<i>${t('Резюме и возражения по каждому звонку в AERA.', 'Summaries and objections of each call are in AERA.')}</i>`,
    )
  }
  return lines
}

export async function renderReport(
  deps: Pick<ReportDeps, 'nativeRecords' | 'now' | 'callStats'>,
  repo: WorkspaceRepository,
  subscription: ReportSubscription,
  slice: Extract<ResolvedSlice, { ok: true }>,
  slot: string,
  lang: Lang,
): Promise<RenderedReport> {
  const workspace = await repo.getWorkspace()
  const zone = subscription.timezone
  const header = [
    `<b>${escapeHtml(subscription.name)}</b>`,
    `<i>${escapeHtml(workspace.name)} · ${escapeHtml(slice.name)}</i>`,
  ]
  if (slice.type === 'call_analysis') {
    const callStats = callStatsProvider(deps)
    if (!callStats) throw new Error('CALL_STATS_UNAVAILABLE')
    const { period } = reportAnalysisWindow(
      subscription,
      new Date(slot),
      null,
      workspace.entitlements.historyDays,
    )
    const stats = await callStats(repo.workspaceId, new Date(period.from), new Date(period.to))
    return {
      text: truncate(
        [
          `<b>${escapeHtml(subscription.name)}</b>`,
          `<i>${escapeHtml(workspace.name)} · ${escapeHtml(CALL_SLICE_NAME[lang])}</i>`,
          `${escapeHtml(pick(lang, 'Период', 'Period'))}: ${escapeHtml(formatDate(period.from, zone, lang))} – ${escapeHtml(formatDate(period.to, zone, lang))} (${escapeHtml(zone)})`,
          '',
          ...callReportLines(stats, lang),
        ].join('\n'),
      ),
    }
  }
  if (slice.type === 'metric_report') {
    const source = metricReportSource()
    if (!source) throw new Error('METRIC_REPORTS_UNAVAILABLE')
    const window = reportAnalysisWindow(
      subscription,
      new Date(slot),
      slice.periodDays,
      workspace.entitlements.historyDays,
    )
    const lines = (await source.render(repo, slice.id, window, lang)) ?? [
      `<i>${escapeHtml(pick(lang, 'Отчёт удалён.', 'The report was deleted.'))}</i>`,
    ]
    return {
      text: truncate(
        [
          ...header,
          `${escapeHtml(pick(lang, 'Период', 'Period'))}: ${escapeHtml(formatDate(window.period.from, zone, lang))} – ${escapeHtml(formatDate(window.period.to, zone, lang))} (${escapeHtml(zone)})`,
          `${escapeHtml(pick(lang, 'Сравнение', 'Compared with'))}: ${escapeHtml(formatDate(window.comparison.from, zone, lang))} – ${escapeHtml(formatDate(window.comparison.to, zone, lang))}`,
          '',
          ...(lines.length
            ? lines
            : [
                `<i>${escapeHtml(pick(lang, 'В отчёте нет показателей.', 'The report has no metrics.'))}</i>`,
              ]),
        ].join('\n'),
      ),
    }
  }
  if (slice.type === 'native_saved_view') {
    const count = await countNativeView(deps, repo.workspaceId, slice, subscription.ownerUserId)
    const value =
      count === null
        ? `— <i>${escapeHtml(
            pick(
              lang,
              `больше ${REPORT_LIMITS.nativeCountLimit} записей, точное число в AERA`,
              `more than ${REPORT_LIMITS.nativeCountLimit} records, see AERA for the exact number`,
            ),
          )}</i>`
        : `<b>${count}</b>`
    return {
      text: truncate(
        [
          ...header,
          `${escapeHtml(pick(lang, 'На', 'As of'))} ${escapeHtml(formatDate(slot, zone, lang))} (${escapeHtml(zone)})`,
          '',
          `${escapeHtml(pick(lang, 'Записей в списке', 'Records in the list'))}: ${value}`,
          `<i>${escapeHtml(pick(lang, 'Сравнение с прошлым периодом для списка CRM недоступно.', 'No comparison is available for a CRM list.'))}</i>`,
        ].join('\n'),
      ),
    }
  }

  const { period, comparison } = reportAnalysisWindow(
    subscription,
    new Date(slot),
    slice.periodDays,
    workspace.entitlements.historyDays,
  )
  const analysis = await analyzeWorkspace(repo, {
    period,
    comparison,
    now: (deps.now ?? (() => new Date()))(),
    ...(slice.filters ? { filters: slice.filters } : {}),
  })
  const keys = slice.metricKeys
  const metrics = keys.map((key) => analysis.current.metrics[key] as MetricResult)
  const lines = keys.length
    ? keys.map((key) => metricLine(key, analysis, lang))
    : [`<i>${escapeHtml(pick(lang, 'В срезе нет показателей.', 'The slice has no metrics.'))}</i>`]
  return {
    text: truncate(
      [
        ...header,
        `${escapeHtml(pick(lang, 'Период', 'Period'))}: ${escapeHtml(formatDate(period.from, zone, lang))} – ${escapeHtml(formatDate(period.to, zone, lang))} (${escapeHtml(zone)})`,
        `${escapeHtml(pick(lang, 'Сравнение', 'Compared with'))}: ${escapeHtml(formatDate(comparison.from, zone, lang))} – ${escapeHtml(formatDate(comparison.to, zone, lang))}`,
        '',
        ...lines,
        '',
        freshnessLine(metrics, lang),
        sourcesLine(analysis, metrics, lang),
        ...limitationLines(analysis, lang),
      ]
        .filter((line) => line !== null)
        .join('\n'),
    ),
  }
}

function freshnessLine(metrics: MetricResult[], lang: Lang): string {
  const ages = metrics
    .map((m) => m.dataFreshnessSeconds)
    .filter((age): age is number => age !== null)
  if (ages.length === 0)
    return `<i>${escapeHtml(pick(lang, 'Свежесть данных неизвестна.', 'Data freshness is unknown.'))}</i>`
  const minutes = Math.round(Math.max(...ages) / 60)
  const age =
    minutes < 60
      ? pick(lang, `${minutes} мин`, `${minutes} min`)
      : minutes < 48 * 60
        ? pick(lang, `${Math.round(minutes / 60)} ч`, `${Math.round(minutes / 60)} h`)
        : pick(lang, `${Math.round(minutes / 1440)} дн`, `${Math.round(minutes / 1440)} d`)
  return `<i>${escapeHtml(pick(lang, `Данные обновлены не позже чем ${age} назад.`, `Data is at most ${age} old.`))}</i>`
}

function sourcesLine(
  analysis: Pick<WorkspaceAnalysis, 'connections'>,
  metrics: MetricResult[],
  lang: Lang,
): string {
  const ids = new Set(metrics.flatMap((m) => m.provenance.map((p) => p.connectionId)))
  const names = analysis.connections
    .filter((c) => ids.has(c.id))
    .map((c) => c.displayName)
    .sort((a, b) => a.localeCompare(b))
  return `<i>${escapeHtml(pick(lang, 'Источники', 'Sources'))}: ${names.length ? escapeHtml(names.join(', ')) : '—'}</i>`
}

function limitationLines(analysis: Pick<WorkspaceAnalysis, 'limitations'>, lang: Lang): string[] {
  if (analysis.limitations.length === 0) return []
  const text: Record<string, [string, string]> = {
    TEAM_DIMENSION_ABSENT: [
      'фильтр по команде не применим к данным источников',
      'the team filter does not apply to source data',
    ],
    UNKNOWN_CONNECTION: [
      'источник из среза больше не подключён',
      'the slice source is no longer connected',
    ],
    FILTER_APPLIED: ['показаны данные с фильтром среза', 'numbers are filtered by the slice'],
  }
  return [
    `<i>${escapeHtml(pick(lang, 'Ограничения', 'Limitations'))}: ${escapeHtml(
      [
        ...new Set(
          analysis.limitations.map((l) => {
            const entry = text[l.code]
            return entry ? pick(lang, entry[0], entry[1]) : l.code
          }),
        ),
      ].join('; '),
    )}</i>`,
  ]
}

function reportPlainText(text: string): string {
  return text
    .replace(/<\/?(?:b|i)>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

export const DELIVERED_MARK = '✓ Доставлено'
/** Shown on a report sent again after the first attempt may not have reached Telegram. */
export const RESEND_NOTE = 'Досылка: прошлая отправка могла не дойти из-за связи с Telegram.'

export function telegramReportSender(
  botToken: string,
  options: { deliveredMark?: boolean } = {},
): TelegramReportSender {
  return async ({ chatId, text }) => {
    let response: Response
    try {
      response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      return {
        ok: false,
        kind: name === 'TimeoutError' || name === 'AbortError' ? 'unknown' : 'retryable',
      }
    }
    if (response.status === 429 || response.status >= 500) return { ok: false, kind: 'retryable' }
    if (!response.ok) return { ok: false, kind: 'rejected' }
    const body = (await response.json().catch(() => null)) as {
      ok?: boolean
      result?: { message_id?: number }
    } | null
    if (!body?.ok) return { ok: false, kind: 'rejected' }
    const messageId = body.result?.message_id
    // «Доставлено»: Telegram accepted the message, so the recipient sees the mark under it.
    if (options.deliveredMark && typeof messageId === 'number' && text.length < 3900)
      await fetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          message_id: messageId,
          text: `${text}\n\n<i>${DELIVERED_MARK}</i>`,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined)
    return { ok: true, messageId: String(messageId ?? '') }
  }
}

export type ReportSweepReport = {
  workspaces: number
  scheduled: number
  sent: number
  retried: number
  failed: number
  skipped: number
  unknown: number
  errors: number
}

const LEASE_MS = 5 * 60_000

function memberHas(
  memberships: Awaited<ReturnType<TenantStore['listMemberships']>>,
  workspaceId: string,
  permission: WorkspacePermission,
) {
  const membership = memberships.find((m) => m.workspaceId === workspaceId)
  return Boolean(
    membership &&
    membership.status === 'active' &&
    workspaceRoleHasPermission(membership.role, permission),
  )
}

function configuredChannel(
  deps: ReportDeps,
  channel: ReportDeliveryChannel,
): TelegramReportChannel | MaxReportChannel | EmailReportChannel | undefined {
  if (channel === 'telegram') return deps.telegram
  if (channel === 'max') return deps.max
  return deps.email
}

async function reportDestination(
  deps: ReportDeps,
  channel: ReportDeliveryChannel,
  userId: string,
  workspaceId: string,
  reportName: string,
): Promise<{ chatId: string; language: Lang; send: ReportSender } | null> {
  if (channel === 'telegram') {
    const telegram = deps.telegram
    const account = telegram ? await telegram.accounts.getAccountByUserId(userId) : undefined
    if (!telegram || !account) return null
    return {
      chatId: account.telegramUserId,
      language: account.language,
      send: async (message) => {
        const result = await telegram.send(message)
        if (result.ok) return acceptedDelivery(result.messageId)
        if (result.kind === 'retryable') return retryableDelivery('PROVIDER_UNAVAILABLE')
        if (result.kind === 'unknown') return unknownDelivery('DELIVERY_OUTCOME_UNKNOWN')
        return rejectedDelivery('PROVIDER_REJECTED')
      },
    }
  }
  if (channel === 'max') {
    const account = deps.max ? await deps.max.accounts.getAccountByUserId(userId) : null
    return deps.max && account && !account.stoppedAt
      ? { chatId: account.chatId, language: account.language, send: deps.max.send }
      : null
  }
  if (!deps.email) return null
  const user = await deps.email.users.getUser(userId)
  if (!user || !user.emailVerifiedAt || user.disabledAt) return null
  return {
    chatId: user.email,
    language: 'ru',
    send: async ({ text }) => {
      try {
        const { acceptanceId } = await deps.email!.mail({
          workspaceId,
          from: deps.email!.from,
          to: user.email,
          subject: `AERA — ${reportName}`,
          text: reportPlainText(text),
        })
        return acceptedDelivery(acceptanceId)
      } catch (error) {
        if (error instanceof SmtpUnconfirmedDeliveryError)
          return unknownDelivery('DELIVERY_OUTCOME_UNKNOWN')
        if (error instanceof MailAddressError) return rejectedDelivery('PROVIDER_REJECTED')
        if (error instanceof SmtpReplyError && error.permanent)
          return rejectedDelivery('PROVIDER_REJECTED')
        return retryableDelivery('PROVIDER_UNAVAILABLE')
      }
    },
  }
}

export function createReportSweep(
  deps: ReportDeps & { workspaceLimit?: number; leaseOwner?: string },
) {
  const now = deps.now ?? (() => new Date())
  const newId = deps.newId ?? (() => `rd_${randomUUID()}`)
  const leaseOwner = deps.leaseOwner ?? `reports:${randomUUID()}`
  const touch = async (
    workspaceId: string,
    id: string,
    patch: Parameters<ReportSubscriptionStore['patch']>[2],
  ) => deps.store.patch(workspaceId, id, patch)

  return async function sweep(): Promise<ReportSweepReport> {
    const report: ReportSweepReport = {
      workspaces: 0,
      scheduled: 0,
      sent: 0,
      retried: 0,
      failed: 0,
      skipped: 0,
      unknown: 0,
      errors: 0,
    }
    const at = now()
    const nowIso = at.toISOString()
    let budget: number = REPORT_LIMITS.deliveriesPerSweep
    for (const workspaceId of await deps.store.dueWorkspaces(nowIso, deps.workspaceLimit ?? 50)) {
      report.workspaces += 1
      try {
        for (const sub of await deps.store.dueSubscriptions(workspaceId, nowIso, 50)) {
          const slot = latestDueSlot(sub, new Date(sub.nextRunAt!), at)
          const next = nextReportSlot(sub, slot)
          const result = await deps.store.scheduleSlot({
            workspaceId,
            subscriptionId: sub.id,
            expectedNextRunAt: sub.nextRunAt!,
            nextRunAt: next.toISOString(),
            delivery: {
              id: newId(),
              workspaceId,
              subscriptionId: sub.id,
              slot: slot.toISOString(),
              status: 'pending',
              attempts: 0,
              nextAttemptAt: nowIso,
              leaseOwner: null,
              leaseExpiresAt: null,
              providerMessageId: null,
              errorCode: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              sentAt: null,
            },
          })
          if (result === 'scheduled') report.scheduled += 1
        }
        for (const lost of await deps.store.abandonUnknown(workspaceId, nowIso)) {
          report.unknown += 1
          await touch(workspaceId, lost.subscriptionId, {
            lastError: 'DELIVERY_OUTCOME_UNKNOWN',
            lastFailureAt: nowIso,
          })
        }
        if (budget <= 0) continue
        const claimed = await deps.store.claimDeliveries(workspaceId, {
          now: nowIso,
          leaseOwner,
          leaseUntil: new Date(at.getTime() + LEASE_MS).toISOString(),
          limit: budget,
        })
        budget -= claimed.length
        for (const delivery of claimed) {
          const outcome = await deliver(workspaceId, delivery)
          report[outcome] += 1
        }
      } catch (error) {
        report.errors += 1
        log({
          event: 'reports.workspace_error',
          workspaceId,
          error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
        })
      }
    }
    return report
  }

  async function deliver(
    workspaceId: string,
    delivery: ReportDelivery,
  ): Promise<'sent' | 'retried' | 'failed' | 'skipped'> {
    const at = now().toISOString()
    const finish = (
      status: 'pending' | 'sent' | 'failed' | 'skipped',
      errorCode: ReportDeliveryError | null,
      extra: { providerMessageId?: string; nextAttemptAt?: string } = {},
    ) =>
      deps.store.finishDelivery(workspaceId, delivery.id, leaseOwner, {
        status,
        errorCode,
        providerMessageId: extra.providerMessageId ?? null,
        nextAttemptAt: extra.nextAttemptAt ?? at,
        at,
      })
    const fail = async (code: ReportDeliveryError) => {
      await finish('failed', code)
      await touch(workspaceId, delivery.subscriptionId, { lastError: code, lastFailureAt: at })
      return 'failed' as const
    }
    const skip = async (code: ReportDeliveryError) => {
      await finish('skipped', code)
      await touch(workspaceId, delivery.subscriptionId, { lastError: code, lastFailureAt: at })
      return 'skipped' as const
    }
    const retry = async (code: ReportDeliveryError) => {
      if (delivery.attempts >= REPORT_LIMITS.maxAttempts) return fail('RETRY_EXHAUSTED')
      await finish('pending', code, {
        nextAttemptAt: new Date(
          Date.parse(at) + reportRetryDelayMs(delivery.attempts),
        ).toISOString(),
      })
      await touch(workspaceId, delivery.subscriptionId, { lastError: code, lastFailureAt: at })
      return 'retried' as const
    }

    const sub = await deps.store.get(workspaceId, delivery.subscriptionId)
    if (!sub || !sub.enabled || sub.status !== 'active') {
      await finish('skipped', 'SUBSCRIPTION_DISABLED')
      return 'skipped'
    }
    const repo = await deps.tenants.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active') return skip('WORKSPACE_INACTIVE')
    if (deps.isFrozen && (await deps.isFrozen(workspaceId))) return skip('WORKSPACE_FROZEN')
    const permission = SLICE_PERMISSION[sub.sliceType]
    if (!memberHas(await deps.tenants.listMemberships(sub.ownerUserId), workspaceId, permission))
      return skip('OWNER_INACTIVE')
    if (
      !memberHas(
        await deps.tenants.listMemberships(sub.recipientUserId),
        workspaceId,
        permission,
      ) ||
      (deps.isUserActive && !(await deps.isUserActive(sub.recipientUserId)))
    )
      return skip('RECIPIENT_INACTIVE')

    const slice = await resolveReportSlice(deps, repo, sub.sliceType, sub.sliceId, sub.ownerUserId)
    if (!slice.ok) {
      await finish('skipped', slice.reason)
      await touch(workspaceId, sub.id, {
        status: 'invalid',
        invalidReason: slice.reason,
        nextRunAt: null,
        lastError: slice.reason,
        lastFailureAt: at,
      })
      return 'skipped'
    }
    const destination = await reportDestination(
      deps,
      sub.deliveryChannel,
      sub.recipientUserId,
      workspaceId,
      sub.name,
    )
    if (!destination) return fail('RECIPIENT_NOT_LINKED')
    const since = new Date(Date.parse(at) - DAY_MS).toISOString()
    if (
      (await deps.store.countSentSince(workspaceId, since)) >=
      REPORT_LIMITS.deliveriesPerWorkspacePerDay
    )
      return fail('DAILY_LIMIT_REACHED')

    let rendered: RenderedReport
    try {
      rendered = await renderReport(deps, repo, sub, slice, delivery.slot, destination.language)
    } catch {
      return retry('RENDER_FAILED')
    }
    if (!(await deps.store.markSending(workspaceId, delivery.id, leaseOwner, at))) return 'skipped'
    const text =
      delivery.errorCode === 'DELIVERY_OUTCOME_UNKNOWN' && sub.deliveryChannel === 'telegram'
        ? `<i>${RESEND_NOTE}</i>\n\n${rendered.text}`
        : rendered.text
    const result = await destination.send({ chatId: destination.chatId, text })
    if (result.kind === 'accepted') {
      await finish('sent', null, { providerMessageId: result.providerMessageId })
      await touch(workspaceId, sub.id, { lastSuccessfulDeliveryAt: at, lastError: null })
      return 'sent'
    }
    if (result.kind === 'retryable') return retry('PROVIDER_UNAVAILABLE')
    // A dropped Telegram connection leaves the outcome unknown: send once more, marked as a
    // re-send, instead of losing the report. A second unknown outcome stops there.
    if (
      result.kind === 'unknown' &&
      sub.deliveryChannel === 'telegram' &&
      delivery.errorCode !== 'DELIVERY_OUTCOME_UNKNOWN'
    )
      return retry('DELIVERY_OUTCOME_UNKNOWN')
    if (result.kind === 'unknown') return fail('DELIVERY_OUTCOME_UNKNOWN')
    return fail('PROVIDER_REJECTED')
  }
}

function log(entry: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(entry)}\n`)
}

export function startReportScheduler(deps: ReportDeps & { intervalMs?: number }): {
  stop: () => Promise<void>
} {
  const sweep = createReportSweep(deps)
  let inFlight: Promise<unknown> | null = null
  let stopped = false
  const tick = () => {
    if (stopped || inFlight) return
    inFlight = sweep()
      .then((report) => {
        if (report.workspaces > 0) log({ event: 'reports.sweep', ...report })
      })
      .catch((error: unknown) =>
        log({
          event: 'reports.sweep_error',
          error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
        }),
      )
      .finally(() => {
        inFlight = null
      })
  }
  const first = setTimeout(tick, 5_000)
  first.unref()
  const timer = setInterval(tick, deps.intervalMs ?? 60_000)
  timer.unref()
  return {
    stop: async () => {
      stopped = true
      clearTimeout(first)
      clearInterval(timer)
      if (inFlight) await inFlight
    },
  }
}

function subscriptionDto(
  sub: ReportSubscription,
  extra: { sliceName: string | null; recipientReady: boolean },
): ReportSubscriptionDto {
  const { workspaceId: _ws, ...rest } = sub
  return { ...rest, ...extra }
}

function deliveryDto(delivery: ReportDelivery): ReportDeliveryDto {
  return {
    id: delivery.id,
    slot: delivery.slot,
    status: delivery.status,
    attempts: delivery.attempts,
    errorCode: delivery.errorCode,
    nextAttemptAt: delivery.nextAttemptAt,
    sentAt: delivery.sentAt,
  }
}

const SLICE_ERROR_STATUS: Record<ReportInvalidReason, HttpStatus> = {
  SLICE_DELETED: 404,
  SLICE_FORBIDDEN: 404,
  SLICE_UNSUPPORTED: 422,
}

export function registerReportSubscriptionRoutes(
  app: Hono<Env>,
  deps: ReportDeps & { auth: AuthService },
) {
  const now = deps.now ?? (() => new Date())
  const newId = () => `rs_${randomUUID()}`
  const access = async (c: Context<Env>, permission: WorkspacePermission) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId')
    const memberships = await deps.tenants.listMemberships(userId)
    const membership = memberships.find((item) => item.workspaceId === workspaceId)
    if (!membership || !workspaceId || membership.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (!workspaceRoleHasPermission(membership.role, permission))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.tenants.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (deps.isFrozen && c.req.method !== 'GET' && (await deps.isFrozen(workspaceId)))
      throw new HttpError(403, 'PRODUCT_ACCESS_READ_ONLY', 'errors.productAccessReadOnly')
    const manager = workspaceRoleHasPermission(membership.role, 'members.manage')
    return { workspaceId, userId, repo, manager }
  }

  const visible = (sub: ReportSubscription, userId: string, manager: boolean) =>
    manager || sub.ownerUserId === userId || sub.recipientUserId === userId
  const editable = (sub: ReportSubscription, userId: string, manager: boolean) =>
    manager || sub.ownerUserId === userId

  const recipientReady = async (sub: ReportSubscription) =>
    Boolean(
      await reportDestination(
        deps,
        sub.deliveryChannel,
        sub.recipientUserId,
        sub.workspaceId,
        sub.name,
      ),
    )

  const present = async (repo: WorkspaceRepository, sub: ReportSubscription) => {
    const slice =
      sub.status === 'active'
        ? await resolveReportSlice(deps, repo, sub.sliceType, sub.sliceId, sub.ownerUserId).catch(
            () => null,
          )
        : null
    return subscriptionDto(sub, {
      sliceName: slice && slice.ok ? slice.name : null,
      recipientReady: await recipientReady(sub),
    })
  }

  const audit = (
    repo: WorkspaceRepository,
    actorId: string,
    action: AuditAction,
    sub: ReportSubscription,
  ) =>
    repo.appendAudit({
      id: `aud_${randomUUID()}`,
      actorId,
      action,
      targetType: 'report_subscription',
      targetId: sub.id,
      at: now().toISOString(),
      details: {
        sliceType: sub.sliceType,
        sliceId: sub.sliceId,
        frequency: sub.frequency,
        deliveryChannel: sub.deliveryChannel,
        recipientUserId: sub.recipientUserId,
        enabled: sub.enabled,
      },
    })

  const validate = async (
    ctx: Awaited<ReturnType<typeof access>>,
    input: ReportSubscriptionInput,
    ownerUserId: string,
  ) => {
    if (input.recipientUserId !== ctx.userId && !ctx.manager)
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden', {
        recipientUserId: 'FORBIDDEN',
      })
    const permission = SLICE_PERMISSION[input.sliceType]
    if (
      !memberHas(
        await deps.tenants.listMemberships(input.recipientUserId),
        ctx.workspaceId,
        permission,
      )
    )
      throw new HttpError(422, 'RECIPIENT_NOT_MEMBER', 'errors.validation', {
        recipientUserId: 'NOT_MEMBER',
      })
    if (
      !(REPORT_DELIVERY_CHANNELS as readonly string[]).includes(input.deliveryChannel) ||
      !configuredChannel(deps, input.deliveryChannel)
    )
      throw new HttpError(422, 'CHANNEL_UNAVAILABLE', 'errors.validation', {
        deliveryChannel: 'UNAVAILABLE',
      })
    if (
      !(await reportDestination(
        deps,
        input.deliveryChannel,
        input.recipientUserId,
        ctx.workspaceId,
        input.name,
      ))
    )
      throw new HttpError(422, 'RECIPIENT_NOT_LINKED', 'errors.validation', {
        recipientUserId: 'NOT_LINKED',
      })
    const slice = await resolveReportSlice(
      deps,
      ctx.repo,
      input.sliceType,
      input.sliceId,
      ownerUserId,
    )
    if (!slice.ok)
      throw new HttpError(SLICE_ERROR_STATUS[slice.reason], slice.reason, 'errors.validation', {
        sliceId: slice.reason,
      })
  }

  const parse = (body: unknown, base: ReportSubscriptionInput | null) => {
    const parsed = parseReportSubscriptionInput(body, base)
    if ('fields' in parsed)
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', parsed.fields)
    return parsed.input
  }
  const nextRun = (input: ReportSubscriptionInput) =>
    input.enabled ? nextReportSlot(input, now()).toISOString() : null

  app.get('/workspaces/:workspaceId/report-subscriptions', async (c) => {
    const ctx = await access(c, 'reports.read')
    const all = await deps.store.list(ctx.workspaceId)
    const items = await Promise.all(
      all
        .filter((sub) => visible(sub, ctx.userId, ctx.manager))
        .map((sub) => present(ctx.repo, sub)),
    )
    return c.json<ReportSubscriptionsDto>({
      items,
      limits: {
        perWorkspace: REPORT_LIMITS.subscriptionsPerWorkspace,
        perOwner: REPORT_LIMITS.subscriptionsPerOwner,
        deliveriesPerWorkspacePerDay: REPORT_LIMITS.deliveriesPerWorkspacePerDay,
      },
      channels: REPORT_DELIVERY_CHANNELS.map((channel) => ({
        channel,
        available: Boolean(configuredChannel(deps, channel)),
      })),
    })
  })

  app.get('/workspaces/:workspaceId/report-slices', async (c) => {
    const ctx = await access(c, 'reports.read')
    const items: ReportSliceOptionDto[] = []
    for (const view of await ctx.repo.listAnalyticsViews())
      if (view.visibility === 'shared' || view.ownerUserId === ctx.userId)
        items.push({
          sliceType: 'analytics_view',
          sliceId: view.id,
          name: view.name,
          supported: true,
        })
    for (const dataset of await ctx.repo.listDatasets())
      items.push({
        sliceType: 'saved_dataset',
        sliceId: dataset.id,
        name: dataset.name,
        supported: dataset.source.kind === 'metrics',
      })
    for (const document of await ctx.repo.listWorkspaceDocuments(REPORT_COLLECTION)) {
      const report = document.doc as { name?: string; visibility?: string; ownerUserId?: string }
      if (report.visibility === 'shared' || report.ownerUserId === ctx.userId)
        items.push({
          sliceType: 'metric_report',
          sliceId: document.id,
          name: report.name ?? document.id,
          supported: Boolean(metricReportSource()),
        })
    }
    if (callStatsProvider(deps)) {
      const workspace = await ctx.repo.getWorkspace()
      items.push({
        sliceType: 'call_analysis',
        sliceId: CALL_ANALYSIS_SLICE_ID,
        name: CALL_SLICE_NAME[workspace.locale?.toLowerCase().startsWith('en') ? 'en' : 'ru'],
        supported: true,
      })
    }
    if (deps.nativeRecords) {
      const result = await deps.nativeRecords.run(
        ctx.workspaceId,
        { type: 'views', op: 'list', object: null },
        nativeContext(deps, ctx.userId),
      )
      const body = result.body as { items?: Array<{ id: string; name: string }> }
      for (const view of body.items ?? [])
        items.push({
          sliceType: 'native_saved_view',
          sliceId: view.id,
          name: view.name,
          supported: true,
        })
    }
    return c.json<ReportSlicesDto>({ items })
  })

  app.post('/workspaces/:workspaceId/report-subscriptions', async (c) => {
    const ctx = await access(c, 'reports.subscriptions.manage')
    const input = parse(await c.req.json().catch(() => undefined), null)
    const existing = await deps.store.list(ctx.workspaceId)
    if (existing.length >= REPORT_LIMITS.subscriptionsPerWorkspace)
      throw new HttpError(409, 'REPORT_SUBSCRIPTION_LIMIT', 'errors.limitReached', {
        workspace: String(REPORT_LIMITS.subscriptionsPerWorkspace),
      })
    if (
      existing.filter((s) => s.ownerUserId === ctx.userId).length >=
      REPORT_LIMITS.subscriptionsPerOwner
    )
      throw new HttpError(409, 'REPORT_SUBSCRIPTION_LIMIT', 'errors.limitReached', {
        owner: String(REPORT_LIMITS.subscriptionsPerOwner),
      })
    await validate(ctx, input, ctx.userId)
    const at = now().toISOString()
    const sub: ReportSubscription = {
      ...input,
      id: newId(),
      workspaceId: ctx.workspaceId,
      ownerUserId: ctx.userId,
      status: 'active',
      invalidReason: null,
      nextRunAt: nextRun(input),
      lastScheduledSlot: null,
      lastSuccessfulDeliveryAt: null,
      lastFailureAt: null,
      lastError: null,
      createdAt: at,
      updatedAt: at,
    }
    await deps.store.insert(sub)
    await audit(ctx.repo, ctx.userId, 'report_subscription_created', sub)
    return c.json<ReportSubscriptionDto>(await present(ctx.repo, sub), 201)
  })

  const load = async (ctx: Awaited<ReturnType<typeof access>>, id: string) => {
    const sub = await deps.store.get(ctx.workspaceId, id)
    if (!sub || !visible(sub, ctx.userId, ctx.manager))
      throw new HttpError(404, 'REPORT_SUBSCRIPTION_NOT_FOUND', 'errors.notFound')
    return sub
  }

  app.get('/workspaces/:workspaceId/report-subscriptions/:id', async (c) => {
    const ctx = await access(c, 'reports.read')
    const sub = await load(ctx, c.req.param('id'))
    const deliveries = await deps.store.listDeliveries(ctx.workspaceId, sub.id, 20)
    return c.json<ReportSubscriptionDetailDto>({
      ...(await present(ctx.repo, sub)),
      deliveries: deliveries.map(deliveryDto),
    })
  })

  app.patch('/workspaces/:workspaceId/report-subscriptions/:id', async (c) => {
    const ctx = await access(c, 'reports.subscriptions.manage')
    const sub = await load(ctx, c.req.param('id'))
    if (!editable(sub, ctx.userId, ctx.manager))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const input = parse(await c.req.json().catch(() => undefined), sub)
    await validate(ctx, input, sub.ownerUserId)
    const updated: ReportSubscription = {
      ...sub,
      ...input,
      status: 'active',
      invalidReason: null,
      nextRunAt: nextRun(input),
      updatedAt: now().toISOString(),
    }
    await deps.store.update(updated)
    await audit(ctx.repo, ctx.userId, 'report_subscription_updated', updated)
    return c.json<ReportSubscriptionDto>(await present(ctx.repo, updated))
  })

  app.delete('/workspaces/:workspaceId/report-subscriptions/:id', async (c) => {
    const ctx = await access(c, 'reports.subscriptions.manage')
    const sub = await load(ctx, c.req.param('id'))
    if (!editable(sub, ctx.userId, ctx.manager))
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    await deps.store.delete(ctx.workspaceId, sub.id)
    await audit(ctx.repo, ctx.userId, 'report_subscription_deleted', sub)
    return c.body(null, 204)
  })
}
