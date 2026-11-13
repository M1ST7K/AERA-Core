import { randomUUID } from 'node:crypto'
import type { CalendarStore } from '@aera/db'
import type {
  CanonicalRecord,
  Connection,
  StaleDeal,
  WorkspacePermission,
  WorkspaceRole,
} from '@aera/domain'
import type { TenantStore, WorkspaceRepository } from '@aera/ingestion'
import type { Context, Hono } from 'hono'
import { HttpError, jsonObject, type Env } from './http'
import { loadSuppressionMatcher, staleDealEvent } from './signal-suppression'
import { staleDealAlertKey } from './stale-deal-alerts'
import { loadStaleDeals } from './stale-deals'
import { escapeHtml, type Lang } from './telegram-text'

/**
 * Follow-ups after a meeting or an analysed call (feature 6), call advice tied to a deal
 * (feature 8) and next steps for stale deals in the daily summary (feature 11).
 *
 * - After an analysed call with a next step, or after a meeting, AERA creates one AERA task for
 *   the call/meeting owner (idempotent per call/meeting) and keeps a «следующий шаг» line for
 *   the daily Telegram/MAX summary.
 * - When the call belongs to a deal, the owner gets a short advice in Telegram and MAX with an
 *   «Открыть сделку в CRM» link. Nothing is written to the CRM.
 * - Stale deals get a suggested next step with a deadline and the source they came from.
 */

export const FOLLOWUP_COLLECTION = 'followup'
export const FOLLOWUP_SETTINGS_COLLECTION = 'followup_settings'
const DAY_MS = 86_400_000

export type FollowupSettings = {
  /** Create an AERA task for each follow-up. */
  tasks: boolean
  /** Send call advice for deal calls to Telegram / MAX. */
  advice: boolean
  /** Put next steps into the daily summary. */
  digest: boolean
}
export const DEFAULT_FOLLOWUP_SETTINGS: FollowupSettings = {
  tasks: true,
  advice: true,
  digest: true,
}

export type DealRef = {
  id: string
  label: string | null
  /** «Открыть сделку в CRM»: the provider's own deal page, or the AERA deal card. */
  link: string | null
  /** The CRM the deal lives in (connection name), for «источник». */
  source: string | null
}

export type Followup = {
  id: string
  kind: 'call' | 'meeting'
  subjectId: string
  ownerUserId: string
  text: string
  dueAt: string
  deal: DealRef | null
  taskId: string | null
  advice: {
    telegram: 'sent' | 'failed' | 'skipped' | null
    max: 'sent' | 'failed' | 'skipped' | null
  }
  createdAt: string
}

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,64}$/
const SAFE_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/

/** The provider's deal page. Only known CRM hosts; anything else gives no link. */
export function crmDealLink(
  connection: Pick<Connection, 'accountDescriptor' | 'sourceIdentity' | 'config'>,
  ref: { providerEntityType: string; providerEntityId: string },
): string | null {
  const id = ref.providerEntityId
  if (!SAFE_ID.test(id)) return null
  const host = (connection.accountDescriptor ?? '').toLowerCase()
  const template =
    typeof connection.config?.['template'] === 'string' ? connection.config['template'] : ''
  if (SAFE_HOST.test(host)) {
    if (/\.(amocrm\.ru|amocrm\.com|kommo\.com)$/.test(host))
      return `https://${host}/leads/detail/${id}`
    if (/\.bitrix24\.[a-z.]+$/.test(host) || template === 'bitrix24')
      return `https://${host}/crm/deal/details/${id}/`
    if (/\.pipedrive\.com$/.test(host)) return `https://${host}/deal/${id}`
  }
  const hub = /^rest-api:account:hubspot:(\d{1,20})$/.exec(connection.sourceIdentity ?? '')
  if (hub) return `https://app.hubspot.com/contacts/${hub[1]}/record/0-3/${id}`
  return null
}

const DEAL_TYPES = new Set(['opportunity', 'order', 'booking'])

/** A deal by AERA record id or provider id, with its link and source name. */
export async function resolveDeal(
  repo: Pick<WorkspaceRepository, 'listRecords' | 'listConnections'>,
  dealId: string,
  cabinetUrl: string,
): Promise<DealRef> {
  const [records, connections] = await Promise.all([repo.listRecords(), repo.listConnections()])
  const record = records.find(
    (r: CanonicalRecord) =>
      !r.deleted &&
      DEAL_TYPES.has(r.canonicalType) &&
      (r.id === dealId || r.source.providerEntityId === dealId),
  )
  if (!record)
    return {
      id: dealId,
      label: null,
      link: SAFE_ID.test(dealId)
        ? `${cabinetUrl}/ru/records/deals/${encodeURIComponent(dealId)}`
        : null,
      source: 'AERA',
    }
  const connection = connections.find((c) => c.id === record.connectionId)
  return {
    id: record.id,
    label: record.attributes.displayLabel ?? null,
    link: connection ? crmDealLink(connection, record.source) : null,
    source: connection?.displayName ?? null,
  }
}

function localParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  }).formatToParts(at)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return {
    y: Number(get('year')),
    m: Number(get('month')),
    d: Number(get('day')),
    hour: Number(get('hour')),
    minute: Number(get('minute')),
    weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')),
  }
}

/** 18:00 local time on the local calendar day `offsetDays` after `from`. */
export function localEvening(from: Date, offsetDays: number, timeZone: string, hour = 18): Date {
  const p = localParts(from, timeZone)
  const guess = Date.UTC(p.y, p.m - 1, p.d + offsetDays, hour, 0)
  const q = localParts(new Date(guess), timeZone)
  const shown = Date.UTC(q.y, q.m - 1, q.d, q.hour, q.minute)
  return new Date(guess - (shown - guess))
}

const WEEKDAYS: Array<[RegExp, number]> = [
  [/понедельник/i, 1],
  [/вторник/i, 2],
  [/сред[уы]/i, 3],
  [/четверг/i, 4],
  [/пятниц/i, 5],
  [/суббот/i, 6],
  [/воскресень/i, 0],
]

/**
 * The deadline a next step names («завтра», «до пятницы», «через 3 дня», «15.11»), else the
 * next working day. Always 18:00 local time, never in the past.
 */
export function deadlineOf(text: string, from: Date, timeZone: string): Date {
  const t = text.toLowerCase()
  const now = localParts(from, timeZone)
  let days: number | null = null
  if (/послезавтра/.test(t)) days = 2
  else if (/завтра|tomorrow/.test(t)) days = 1
  else if (/сегодня|today/.test(t)) days = now.hour >= 18 ? 1 : 0
  const inDays = /через\s+(\d{1,2})\s*(дн|день|дня)/.exec(t)
  if (days === null && inDays) days = Number(inDays[1])
  if (days === null && /через\s+неделю|next week/.test(t)) days = 7
  if (days === null)
    for (const [re, wd] of WEEKDAYS)
      if (re.test(t)) {
        days = (wd - now.weekday + 7) % 7 || 7
        break
      }
  const date = /(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?/.exec(t)
  if (days === null && date) {
    const year = date[3] ? (date[3].length === 2 ? 2000 + Number(date[3]) : Number(date[3])) : now.y
    const target = Date.UTC(year, Number(date[2]) - 1, Number(date[1]))
    const today = Date.UTC(now.y, now.m - 1, now.d)
    const diff = Math.round((target - today) / DAY_MS)
    if (diff >= 0 && diff <= 366) days = diff
  }
  if (days === null) {
    // Next working day.
    days = now.weekday === 5 ? 3 : now.weekday === 6 ? 2 : 1
  }
  return localEvening(from, days, timeZone)
}

export async function followupSettings(
  repo: Pick<WorkspaceRepository, 'getWorkspaceDocument'>,
): Promise<FollowupSettings> {
  try {
    const doc = (await repo.getWorkspaceDocument(FOLLOWUP_SETTINGS_COLLECTION, 'default'))?.doc
    return {
      tasks: doc?.['tasks'] !== false,
      advice: doc?.['advice'] !== false,
      digest: doc?.['digest'] !== false,
    }
  } catch {
    return DEFAULT_FOLLOWUP_SETTINGS
  }
}

export type AnalysedCall = {
  id: string
  workspaceId: string
  ownerUserId: string
  dealId: string | null
  completedAt: string
  analysis: {
    summary?: string
    outcome?: string
    nextStep?: { text?: string } | null
    objections?: Array<{ text?: string }>
    score?: { percent: number | null } | null
  } | null
}

export type FollowupChannels = {
  telegram?: (
    userId: string,
    text: string,
    link: string | null,
  ) => Promise<'sent' | 'failed' | 'skipped'>
  max?: (
    userId: string,
    text: string,
    link: string | null,
  ) => Promise<'sent' | 'failed' | 'skipped'>
}

/** Telegram (HTML) / MAX (plain) advice for one deal call. */
export function callAdviceText(
  call: AnalysedCall,
  deal: DealRef,
  lang: Lang,
  html: boolean,
): string {
  const esc = (v: string) => (html ? escapeHtml(v) : v)
  const b = (v: string) => (html ? `<b>${v}</b>` : v)
  const ru = lang === 'ru'
  const a = call.analysis ?? {}
  const lines = [
    b(
      ru
        ? `Совет по звонку · ${esc(deal.label ?? 'сделка')}`
        : `Call advice · ${esc(deal.label ?? 'deal')}`,
    ),
  ]
  if (a.summary) lines.push(esc(a.summary.slice(0, 300)))
  const objections = (a.objections ?? []).map((o) => o.text).filter((t): t is string => Boolean(t))
  if (objections.length)
    lines.push(
      (ru ? 'Возражения: ' : 'Objections: ') + esc(objections.slice(0, 3).join('; ')),
      ru
        ? 'Совет: ответьте на возражение в следующем контакте, начните с него.'
        : 'Advice: open the next contact with the objection.',
    )
  if (a.nextStep?.text)
    lines.push((ru ? 'Следующий шаг: ' : 'Next step: ') + esc(a.nextStep.text.slice(0, 200)))
  else
    lines.push(
      ru
        ? 'Следующий шаг в звонке не назван: договоритесь о нём с клиентом.'
        : 'No next step was agreed on the call: agree one with the client.',
    )
  if (typeof a.score?.percent === 'number')
    lines.push((ru ? 'По стандарту звонка: ' : 'Call standard: ') + `${a.score.percent}%`)
  if (deal.source) lines.push((ru ? 'Источник: ' : 'Source: ') + esc(deal.source))
  if (!html && deal.link)
    lines.push(`${ru ? 'Открыть сделку в CRM' : 'Open the deal in CRM'}: ${deal.link}`)
  return lines.join('\n')
}

async function writeFollowup(repo: WorkspaceRepository, followup: Followup) {
  await repo.putWorkspaceDocument({
    workspaceId: repo.workspaceId,
    collection: FOLLOWUP_COLLECTION,
    id: followup.id,
    doc: followup as unknown as Record<string, unknown>,
    createdAt: followup.createdAt,
    updatedAt: new Date().toISOString(),
  })
}

async function createFollowupTask(
  repo: WorkspaceRepository,
  input: {
    key: string
    title: string
    body: string
    ownerId: string
    dueAt: string
    origin: 'AI' | 'system'
    dealId: string | null
  },
): Promise<string | null> {
  try {
    const result = await repo.work().commit({ key: input.key, hash: input.key }, (engine) => ({
      status: 201,
      body: engine.createTask(
        {
          title: input.title,
          body: input.body,
          type: 'call',
          ownerId: input.ownerId,
          origin: input.origin,
          dueAt: input.dueAt,
          ...(input.dealId && SAFE_ID.test(input.dealId)
            ? { associations: [{ entityType: 'deal', entityId: input.dealId }] }
            : {}),
        },
        'system',
      ),
    }))
    return (result.body as { task?: { id?: string } }).task?.id ?? null
  } catch {
    return null
  }
}

export type FollowupSweepDeps = {
  tenants: TenantStore
  /** Analysed calls completed since the given time (all workspaces). */
  recentCalls: (since: Date) => Promise<AnalysedCall[]>
  calendar?: Pick<CalendarStore, 'listEvents'>
  channels?: FollowupChannels
  isFrozen?: (workspaceId: string) => Promise<boolean>
  cabinetUrl?: string
  now?: () => Date
}

/** One pass: new follow-ups for calls and meetings of the last two days. Idempotent. */
export async function runFollowupSweep(
  deps: FollowupSweepDeps,
): Promise<{ created: number; advised: number }> {
  const now = deps.now ?? (() => new Date())
  const at = now()
  const since = new Date(at.getTime() - 2 * DAY_MS)
  const cabinetUrl = deps.cabinetUrl ?? 'https://aera-platform.ru'
  let created = 0
  let advised = 0
  const calls = await deps.recentCalls(since)
  const byWorkspace = new Map<string, AnalysedCall[]>()
  for (const call of calls)
    byWorkspace.set(call.workspaceId, [...(byWorkspace.get(call.workspaceId) ?? []), call])
  const workspaceIds = deps.calendar
    ? await deps.tenants.listWorkspaceIds()
    : [...byWorkspace.keys()]
  for (const workspaceId of new Set([...workspaceIds, ...byWorkspace.keys()])) {
    try {
      if (await deps.isFrozen?.(workspaceId)) continue
      const repo = await deps.tenants.forWorkspace(workspaceId)
      const workspace = await repo.getWorkspace()
      if ((workspace.status ?? 'active') !== 'active') continue
      const settings = await followupSettings(repo)
      const active = async (userId: string) =>
        (await deps.tenants.listMemberships(userId)).some(
          (m) => m.workspaceId === workspaceId && m.status === 'active',
        )
      for (const call of byWorkspace.get(workspaceId) ?? []) {
        const id = `call:${call.id}`
        if (await repo.getWorkspaceDocument(FOLLOWUP_COLLECTION, id)) continue
        if (!(await active(call.ownerUserId))) continue
        const step = call.analysis?.nextStep?.text?.trim()
        const deal = call.dealId ? await resolveDeal(repo, call.dealId, cabinetUrl) : null
        const text = step
          ? step.slice(0, 200)
          : deal
            ? 'Договориться с клиентом о следующем шаге по сделке'
            : ''
        if (!text) continue
        const dueAt = deadlineOf(text, new Date(call.completedAt), workspace.timezone).toISOString()
        const taskId = settings.tasks
          ? await createFollowupTask(repo, {
              key: `followup:${id}`,
              title: `Следующий шаг: ${text}`.slice(0, 200),
              body: [
                deal?.label ? `Сделка: ${deal.label}` : null,
                call.analysis?.summary
                  ? `Итог звонка: ${call.analysis.summary.slice(0, 600)}`
                  : null,
                'Задача создана после разбора звонка.',
              ]
                .filter(Boolean)
                .join('\n'),
              ownerId: call.ownerUserId,
              dueAt,
              origin: 'AI',
              dealId: call.dealId,
            })
          : null
        const followup: Followup = {
          id,
          kind: 'call',
          subjectId: call.id,
          ownerUserId: call.ownerUserId,
          text,
          dueAt,
          deal,
          taskId,
          advice: { telegram: null, max: null },
          createdAt: at.toISOString(),
        }
        if (deal && settings.advice && deps.channels) {
          const tg = deps.channels.telegram
          const mx = deps.channels.max
          followup.advice.telegram = tg
            ? await tg(call.ownerUserId, callAdviceText(call, deal, 'ru', true), deal.link).catch(
                () => 'failed' as const,
              )
            : null
          followup.advice.max = mx
            ? await mx(call.ownerUserId, callAdviceText(call, deal, 'ru', false), deal.link).catch(
                () => 'failed' as const,
              )
            : null
          if (followup.advice.telegram === 'sent' || followup.advice.max === 'sent') advised += 1
        }
        await writeFollowup(repo, followup)
        created += 1
      }
      if (deps.calendar) {
        const events = await deps.calendar.listEvents(workspaceId, {
          from: since.toISOString(),
          to: at.toISOString(),
        })
        for (const event of events) {
          if (event.status !== 'scheduled' || Date.parse(event.endsAt) > at.getTime()) continue
          const id = `meeting:${event.id}`
          if (await repo.getWorkspaceDocument(FOLLOWUP_COLLECTION, id)) continue
          if (!(await active(event.ownerUserId))) continue
          const deal = event.dealId ? await resolveDeal(repo, event.dealId, cabinetUrl) : null
          const text = `Итоги встречи «${event.title.slice(0, 80)}»: записать договорённости и следующий шаг`
          const dueAt = deadlineOf('', new Date(event.endsAt), workspace.timezone).toISOString()
          const taskId = settings.tasks
            ? await createFollowupTask(repo, {
                key: `followup:${id}`,
                title: text.slice(0, 200),
                body: [
                  deal?.label ? `Сделка: ${deal.label}` : null,
                  'Задача создана после встречи.',
                ]
                  .filter(Boolean)
                  .join('\n'),
                ownerId: event.ownerUserId,
                dueAt,
                origin: 'system',
                dealId: event.dealId,
              })
            : null
          await writeFollowup(repo, {
            id,
            kind: 'meeting',
            subjectId: event.id,
            ownerUserId: event.ownerUserId,
            text,
            dueAt,
            deal,
            taskId,
            advice: { telegram: null, max: null },
            createdAt: at.toISOString(),
          })
          created += 1
        }
      }
    } catch (error) {
      console.error(
        '[followups] workspace failed:',
        error instanceof Error ? error.message : 'unknown',
      )
    }
  }
  return { created, advised }
}

export function startFollowupScheduler(deps: FollowupSweepDeps & { intervalMs?: number }) {
  let running = false
  const tick = () => {
    if (running) return
    running = true
    void runFollowupSweep(deps)
      .catch((error: unknown) =>
        console.error(
          '[followups] sweep failed:',
          error instanceof Error ? error.message : 'unknown',
        ),
      )
      .finally(() => {
        running = false
      })
  }
  const first = setTimeout(tick, 30_000)
  first.unref()
  const timer = setInterval(tick, deps.intervalMs ?? 10 * 60_000)
  timer.unref()
  return () => {
    clearTimeout(first)
    clearInterval(timer)
  }
}

/** Open follow-ups of one user that are due by the end of the next day, for the summary. */
export async function dueFollowups(
  repo: WorkspaceRepository,
  userId: string,
  at: Date,
): Promise<Followup[]> {
  try {
    const horizon = at.getTime() + 2 * DAY_MS
    const docs = await repo.listWorkspaceDocuments(FOLLOWUP_COLLECTION)
    return docs
      .map((d) => d.doc as unknown as Followup)
      .filter(
        (f) =>
          f.ownerUserId === userId &&
          Date.parse(f.dueAt) <= horizon &&
          Date.parse(f.createdAt) > at.getTime() - 7 * DAY_MS,
      )
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
  } catch {
    return []
  }
}

/** A next step for a stale deal: what to do, by when, and the source the deal came from. */
export function staleNextStep(
  deal: StaleDeal,
  at: Date,
  timeZone: string,
): { text: string; dueAt: string } {
  const text =
    deal.missingFields.length > 0
      ? `заполнить ${deal.missingFields.slice(0, 3).join(', ')} и связаться с клиентом`
      : deal.idleDays >= deal.thresholdDays * 2
        ? 'позвонить клиенту: решить, двигать сделку дальше или закрыть'
        : 'связаться с клиентом и договориться о следующем шаге'
  // Twice over the limit: today; otherwise the next working day.
  const dueAt =
    deal.idleDays >= deal.thresholdDays * 2
      ? localEvening(at, 0, timeZone)
      : deadlineOf('', at, timeZone)
  return {
    text,
    dueAt: (dueAt.getTime() < at.getTime() ? localEvening(at, 1, timeZone) : dueAt).toISOString(),
  }
}

const shortDate = (iso: string, timeZone: string, lang: Lang) =>
  new Intl.DateTimeFormat(lang === 'ru' ? 'ru-RU' : 'en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
  }).format(new Date(iso))

/** Daily-summary lines: stale-deal next steps with deadline and source, then due follow-ups. */
export function nextStepDigestLines(input: {
  stale: ReadonlyArray<{ deal: StaleDeal; source: string | null }>
  followups: readonly Followup[]
  at: Date
  timeZone: string
  lang: Lang
  html: boolean
}): string[] {
  const esc = (v: string) => (input.html ? escapeHtml(v) : v)
  const ru = input.lang === 'ru'
  const lines: string[] = []
  const stale = input.stale.slice(0, 5)
  if (stale.length) {
    lines.push(
      input.html
        ? `<b>${ru ? 'Следующие шаги по зависшим сделкам' : 'Next steps for stale deals'}</b>`
        : ru
          ? 'Следующие шаги по зависшим сделкам'
          : 'Next steps for stale deals',
    )
    for (const { deal, source } of stale) {
      const step = staleNextStep(deal, input.at, input.timeZone)
      const name = esc(deal.label ?? (ru ? 'Сделка без названия' : 'Untitled deal'))
      const src = source ? ` · ${ru ? 'источник' : 'source'}: ${esc(source)}` : ''
      lines.push(
        `• ${name}: ${esc(step.text)} — ${ru ? 'до' : 'by'} ${shortDate(step.dueAt, input.timeZone, input.lang)}${src}`,
      )
    }
  }
  const followups = input.followups.slice(0, 5)
  if (followups.length) {
    lines.push(
      input.html
        ? `<b>${ru ? 'Следующие шаги после звонков и встреч' : 'Follow-ups after calls and meetings'}</b>`
        : ru
          ? 'Следующие шаги после звонков и встреч'
          : 'Follow-ups after calls and meetings',
    )
    for (const f of followups) {
      const deal = f.deal?.label ? ` (${esc(f.deal.label)})` : ''
      lines.push(
        `• ${esc(f.text)}${deal} — ${ru ? 'до' : 'by'} ${shortDate(f.dueAt, input.timeZone, input.lang)}`,
      )
    }
  }
  return lines
}

/** One Telegram message with an «Открыть сделку в CRM» URL button. True when accepted. */
export async function sendTelegramWithLink(
  botToken: string,
  chatId: string,
  text: string,
  link: string | null,
): Promise<boolean> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: text.slice(0, 3900),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(link && link.startsWith('https://')
          ? { reply_markup: { inline_keyboard: [[{ text: 'Открыть сделку в CRM', url: link }]] } }
          : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    })
    const body = (await response.json().catch(() => null)) as { ok?: boolean } | null
    return response.ok && body?.ok === true
  } catch {
    return false
  }
}

/**
 * Daily-summary block for one user (feature 11): next steps with deadlines for this user's stale
 * deals and the follow-ups due soon. Suppressed events stay out. Empty when there is nothing.
 */
export async function nextStepDigest(
  repo: WorkspaceRepository,
  userId: string,
  timeZone: string,
  at: Date,
  lang: Lang,
): Promise<string[]> {
  try {
    const settings = await followupSettings(repo)
    if (!settings.digest) return []
    const [scan, suppression, connections] = await Promise.all([
      loadStaleDeals(repo, at),
      loadSuppressionMatcher(repo, at),
      repo.listConnections(),
    ])
    const names = new Map(connections.map((c) => [c.id, c.displayName]))
    const stale = scan.deals
      .filter((deal) => deal.ownerId === userId)
      .filter((deal) => !suppression.isSuppressed(staleDealEvent(deal, staleDealAlertKey(deal))))
      .sort((a, b) => b.idleDays - a.idleDays)
      .map((deal) => ({ deal, source: names.get(deal.connectionId) ?? null }))
    const lines = nextStepDigestLines({
      stale,
      followups: await dueFollowups(repo, userId, at),
      at,
      timeZone,
      lang,
      html: true,
    })
    return lines.length ? [lines.join('\n')] : []
  } catch {
    return []
  }
}

type Access = (
  c: Context<Env>,
  permission?: WorkspacePermission,
) => Promise<{ repo: WorkspaceRepository; role: WorkspaceRole }>

export function registerFollowupRoutes(app: Hono<Env>, deps: { access: Access; now: () => Date }) {
  app.get('/workspaces/:workspaceId/followups', async (c) => {
    const { repo } = await deps.access(c, 'sales.read')
    const mine = c.req.query('owner') === 'me'
    const docs = await repo.listWorkspaceDocuments(FOLLOWUP_COLLECTION)
    const items = docs
      .map((d) => d.doc as unknown as Followup)
      .filter((f) => !mine || f.ownerUserId === c.get('userId'))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 200)
    return c.json({ items, settings: await followupSettings(repo) })
  })

  app.put('/workspaces/:workspaceId/followups/settings', async (c) => {
    const { repo } = await deps.access(c, 'sales.manage')
    const body = await jsonObject(c)
    const current = await followupSettings(repo)
    const next: FollowupSettings = { ...current }
    for (const key of ['tasks', 'advice', 'digest'] as const) {
      if (body[key] === undefined) continue
      if (typeof body[key] !== 'boolean')
        throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation', { [key]: 'INVALID' })
      next[key] = body[key]
    }
    const at = deps.now().toISOString()
    await repo.putWorkspaceDocument({
      workspaceId: repo.workspaceId,
      collection: FOLLOWUP_SETTINGS_COLLECTION,
      id: 'default',
      doc: next,
      createdAt: at,
      updatedAt: at,
    })
    await repo.appendAudit({
      id: `audit_${randomUUID()}`,
      actorId: c.get('userId'),
      action: 'followup_settings_changed',
      targetType: 'followup_settings',
      targetId: 'default',
      at,
      details: { tasks: next.tasks, advice: next.advice, digest: next.digest },
    })
    return c.json({ settings: next })
  })
}
