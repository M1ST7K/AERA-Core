import type { AskAeraLocale, AskBlockDto, AskChartBlockDto } from '@aera/contracts/ask-aera'
import type { WorkspaceRole } from '@aera/domain'
import { z } from 'zod'
import { periodOf } from '../telegram-text'
import { followUpsFor } from './blocks'
import {
  assembleBlocks,
  comparisonFromFacts,
  composerOutputSchema,
  composerPrompt,
  deterministicText,
  openingOf,
  validateComposition,
  type AskAnswerType,
  type AskComposerInput,
  type AskComposerOutput,
  type AskFact,
} from './compose'
import type { AskLoopbackExecutor, AskToolCallResult } from './executor'
import { askTool, permittedTools, type AskPeriodArg, type AskToolDomain } from './registry'

/**
 * Ask agent (ADR-025, flag AERA_ASK_AGENT, default off): router → planner → loopback executor →
 * composer → validator, with a deterministic fallback at every model step. It answers money, deals
 * and tasks questions in this phase; for anything else it returns null and the current Ask path
 * answers unchanged. It never proposes a write: write requests are stopped earlier by Core.
 */

export type AskAgentModel = {
  json(request: {
    stage: 'router' | 'planner' | 'composer'
    system: string
    user: string
    temperature: number
    maxTokens: number
  }): Promise<string>
}

export type AskRoute = {
  answerType: AskAnswerType
  domains: AskToolDomain[]
  period: AskPeriodArg
  /** Two calendar ranges named in the question («ноябрь против октября»). */
  periods: AskPeriodArg[]
  entities: string[]
  mine: boolean
}

export type AskPlannedCall = { tool: string; args: Record<string, unknown> }

export type AskAgentAnswer = {
  answer: string
  blocks: AskBlockDto[]
  followUps: string[]
  route: AskRoute
  calls: Array<{ tool: string; state: AskToolCallResult['state'] }>
  /** True when the model wrote (or planned) part of the answer: the question costs one credit. */
  usedModel: boolean
  composer: 'model' | 'deterministic'
}

const norm = (text: string) => text.toLowerCase().replaceAll('ё', 'е')

/** Domains this phase cannot answer: the current Ask path keeps them. */
/** Questions this agent leaves to the current Ask path: causes (the revenue investigation),
 * the media plan and broadcasts (no read tool yet) and digests of what happened. */
const UNSUPPORTED =
  /почему|из-за чего|медиаплан|рассылк|что (?:важного )?(?:произошл|изменил|случил)/u

/** Domains named outright; when one of them matches, the generic money/deals words do not. */
const SPECIFIC_DOMAINS: Array<[AskToolDomain, RegExp]> = [
  ['reminders', /сч[её]т(?:а|ов|у|ам)?(?![а-я])|инвойс|должник|задолженност/u],
  ['marketing', /канал|директ|реклам|маркетинг|utm/u],
  ['leads', /(?<![а-я])лид(?:ов|ы|а|ам|ами)?(?![а-я])/u],
  ['chats', /чат|переписк|диалог|входящ|не ответили/u],
  ['calendar', /календар|встреч|созвон/u],
  ['service', /тикет|обращени|sla|жалу|сервис-?деск|поддержк/u],
  ['sources', /источник|синхрониз|интеграц|подключени/u],
  ['reports', /отч[её]т/u],
]

const MONTHS = [
  'январ',
  'феврал',
  'март',
  'апрел',
  'ма[йя]',
  'июн',
  'июл',
  'август',
  'сентябр',
  'октябр',
  'ноябр',
  'декабр',
]

/** Requests to change something: never planned here (writes come with pending actions, step 7). */
const WRITE_INTENT =
  /(?<![а-я])(?:переведи|перенеси|поставь|создай|удали|назначь|закрой|измени|отправь|напомни|ответь|перезапусти|запусти|подготовь|сделай|добавь|отметь|закрепи|выстави|оплати)(?![а-я])/u

/** Calendar months named in the question, latest year not in the future. */
function namedMonths(text: string, at: Date): AskPeriodArg[] {
  const found: Array<{ index: number; month: number }> = []
  MONTHS.forEach((stem, month) => {
    const match = new RegExp(`(?<![а-я])${stem}`, 'u').exec(text)
    if (match) found.push({ index: match.index, month })
  })
  return found
    .sort((a, b) => a.index - b.index)
    .map(({ month }) => {
      const year = month > at.getUTCMonth() ? at.getUTCFullYear() - 1 : at.getUTCFullYear()
      const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
      const pad = (value: number) => String(value).padStart(2, '0')
      return { from: `${year}-${pad(month + 1)}-01`, to: `${year}-${pad(month + 1)}-${pad(last)}` }
    })
}

/** Deterministic router; null when the question is outside this phase's domains. */
export function routeQuestion(question: string, at: Date): AskRoute | null {
  const text = norm(question)
  if (UNSUPPORTED.test(text) || WRITE_INTENT.test(text)) return null
  const domains: AskToolDomain[] = SPECIFIC_DOMAINS.filter(([, pattern]) => pattern.test(text)).map(
    ([domain]) => domain,
  )
  if (!domains.length) {
    if (/задач|дела на|to-?do/u.test(text)) domains.push('tasks')
    if (/сделк|воронк|этап|конверси|клиент|компани|завис|план|прогноз/u.test(text))
      domains.push('deals')
    if (/выручк|заработ|оплат|денег|деньг|доход|чек|жд[её]м|получил|продаж|плат/u.test(text))
      domains.push('money')
  }
  if (!domains.length) return null
  const periods = namedMonths(text, at)
  const answerType: AskAnswerType =
    /сравн|по сравнению|против|\bvs\b/u.test(text) || periods.length > 1
      ? 'comparison'
      : /динамик|по дням|по неделям|тренд|график/u.test(text)
        ? 'trend'
        : /конверси|разрез|по менеджер|кто из/u.test(text)
          ? 'table'
          : /какие|список|покажи|перечисли|что у меня|что с /u.test(text)
            ? 'list'
            : 'number'
  const entities = [...question.matchAll(/[«"]([^»"]{2,80})[»"]/gu)].map((match) =>
    match[1]!.trim(),
  )
  return {
    answerType,
    domains,
    period: periods[0] ?? { days: Math.min(365, Math.max(1, periodOf(text))) },
    periods,
    entities,
    mine: /(?<![а-я])(?:мо[иеяй]|у меня|мне)(?![а-я])/u.test(text),
  }
}

/** Calls that answer the route without a model (also the planner's fallback). */
export function deterministicPlan(route: AskRoute, question: string, at: Date): AskPlannedCall[] {
  const text = norm(question)
  const calls: AskPlannedCall[] = []
  if (route.domains.includes('money') && /кто из клиентов|больше всех|крупн/u.test(text)) {
    calls.push({ tool: 'payments.top', args: { period: route.period } })
    return calls
  }
  if (route.domains.includes('deals') && /план|прогноз|выполним/u.test(text)) {
    calls.push({ tool: 'sales.plans', args: {} }, { tool: 'sales.forecast', args: {} })
    return calls
  }
  const only = (domain: AskToolDomain) => route.domains.includes(domain)
  if (only('reminders')) {
    const days = /(\d{1,3})\s*(?:дн|день|дня)/u.exec(text)
    calls.push({
      tool: 'reminders.list',
      args: /просроч/u.test(text) && days ? { minDaysOverdue: Number(days[1]) + 1 } : {},
    })
  }
  if (only('marketing')) calls.push({ tool: 'marketing.channels', args: { period: route.period } })
  if (only('leads'))
    calls.push({ tool: 'leads.list', args: /нов/u.test(text) ? { status: 'new' } : {} })
  if (only('chats'))
    calls.push({
      tool: 'inbox.list',
      args: /не ответ|без ответ|ждут ответ/u.test(text)
        ? { attention: 'reply' }
        : route.mine
          ? { mine: true }
          : {},
    })
  if (only('calendar'))
    calls.push({
      tool: 'calendar.events',
      args: { days: /сегодня/u.test(text) ? 1 : /месяц/u.test(text) ? 31 : 7 },
    })
  if (only('service')) {
    if (/sla|наруш|просроч/u.test(text)) {
      const days = 'days' in route.period ? route.period.days : 30
      calls.push(
        { tool: 'service.sla', args: { days: days <= 7 ? 7 : days <= 30 ? 30 : 90 } },
        { tool: 'service.tickets', args: { sla: 'breached' } },
      )
    } else
      calls.push({
        tool: 'service.tickets',
        args: { limit: 25, ...(route.mine ? { mine: true } : {}) },
      })
  }
  if (only('sources')) calls.push({ tool: 'sources.list', args: {} })
  if (only('reports')) calls.push({ tool: 'reports.list', args: {} })
  if (route.domains.includes('money')) {
    const metric = /жд[её]м|не получили|ожида/u.test(text)
      ? 'a.expected_revenue'
      : /чек/u.test(text)
        ? 'a.avg_verified_revenue_per_completed'
        : 'a.verified_paid_revenue'
    if (
      metric === 'a.verified_paid_revenue' &&
      route.answerType === 'comparison' &&
      route.periods.length > 1
    )
      for (const period of route.periods.slice(0, 2))
        calls.push({ tool: 'revenue.summary', args: { period } })
    else if (metric === 'a.verified_paid_revenue' && route.answerType !== 'number')
      calls.push({ tool: 'revenue.summary', args: { period: route.period } })
    else
      calls.push({
        tool: 'metrics.values',
        args: { metricIds: [metric], period: route.period, series: route.answerType === 'trend' },
      })
  }
  if (route.domains.includes('deals')) {
    const weeks = /(\d+|двух|тр[её]х|одн[уо]й)\s*недел/u.exec(text)
    const words: Record<string, number> = { двух: 2, трех: 3, трёх: 3, одну: 1, одной: 1 }
    if (/завис/u.test(text))
      calls.push({
        tool: 'deals.stale',
        args: weeks ? { minIdleDays: (words[weeks[1]!] ?? Number(weeks[1])) * 7 } : {},
      })
    else if (/конверси|воронк/u.test(text))
      calls.push({ tool: 'records.funnel', args: { period: route.period } })
    else
      calls.push({
        tool: 'records.search',
        args: {
          object: /сделк/u.test(text)
            ? 'deal'
            : /ооо|компани|ип(?![а-я])/u.test(text)
              ? 'company'
              : 'contact',
          ...(route.entities[0] ? { q: route.entities[0] } : {}),
        },
      })
  }
  if (route.domains.includes('tasks')) {
    if (/кто|менеджер/u.test(text)) calls.push({ tool: 'tasks.analytics', args: {} })
    else {
      if (/сегодня|завтра/u.test(text) || !/просроч/u.test(text))
        calls.push({
          tool: 'tasks.list',
          args: {
            mine: route.mine,
            status: 'open',
            ...(/сегодня/u.test(text) ? { dueBefore: at.toISOString().slice(0, 10) } : {}),
          },
        })
      if (/просроч/u.test(text))
        calls.push({ tool: 'tasks.list', args: { mine: route.mine, overdue: true } })
    }
  }
  return calls.slice(0, 4)
}

const routerOutputSchema = z
  .object({
    answerType: z.enum(['number', 'list', 'comparison', 'trend', 'table']),
    domains: z
      .array(
        z.enum([
          'money',
          'deals',
          'tasks',
          'chats',
          'calendar',
          'service',
          'marketing',
          'leads',
          'reminders',
          'reports',
          'sources',
        ]),
      )
      .max(3),
    periodDays: z.number().int().min(1).max(365).optional(),
  })
  .strict()

const plannerOutputSchema = z
  .object({
    calls: z
      .array(
        z.object({ tool: z.string().max(60), args: z.record(z.string(), z.unknown()) }).strict(),
      )
      .max(4),
  })
  .strict()

function parseJson<T>(schema: z.ZodType<T>, raw: string): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

async function plan(
  route: AskRoute,
  question: string,
  role: WorkspaceRole,
  model: AskAgentModel | null,
  at: Date,
): Promise<{ calls: AskPlannedCall[]; usedModel: boolean }> {
  const tools = permittedTools(role, route.domains)
  const fallback = deterministicPlan(route, question, at).filter((call) =>
    tools.some((tool) => tool.name === call.tool),
  )
  if (!model) return { calls: fallback, usedModel: false }
  try {
    const raw = await model.json({
      stage: 'planner',
      temperature: 0.2,
      maxTokens: 400,
      system:
        'Ты планировщик AERA. Выбери до 4 вызовов инструментов, которые нужны для ответа. Верни JSON {"calls":[{"tool":"имя","args":{...}}]}. Только инструменты из списка, аргументы строго по описанию. Период: {"days":N} или {"from":"YYYY-MM-DD","to":"YYYY-MM-DD"}. Никаких действий записи.',
      user: JSON.stringify({
        question,
        route: {
          answerType: route.answerType,
          period: route.period,
          periods: route.periods,
          entities: route.entities,
          mine: route.mine,
        },
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          examples: tool.examples,
        })),
      }),
    })
    const parsed = parseJson(plannerOutputSchema, raw)
    const calls = (parsed?.calls ?? []).filter((call) => {
      const tool = askTool(call.tool)
      return tool && tools.includes(tool) && tool.input.safeParse(call.args).success
    })
    return calls.length ? { calls, usedModel: true } : { calls: fallback, usedModel: true }
  } catch {
    return { calls: fallback, usedModel: false }
  }
}

async function compose(
  input: AskComposerInput,
  model: AskAgentModel | null,
): Promise<{ output: AskComposerOutput; source: 'model' | 'deterministic' }> {
  if (model) {
    let errors: string[] = []
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const prompt = composerPrompt(input, errors)
        const raw = await model.json({
          stage: 'composer',
          temperature: 0.5,
          maxTokens: 700,
          system: prompt.system,
          user: prompt.user,
        })
        const output = parseJson(composerOutputSchema, raw)
        if (!output) {
          errors = ['invalid JSON for {"text","blocks","followUps"}']
          continue
        }
        errors = validateComposition(output, input)
        if (!errors.length) return { output, source: 'model' }
      } catch {
        break
      }
    }
  }
  return { output: deterministicText(input), source: 'deterministic' }
}

/** Joins two money series of equal semantics into one chart with the earlier one as «before». */
function comparisonChart(blocks: AskBlockDto[]): AskChartBlockDto | null {
  const charts = blocks.filter((block): block is AskChartBlockDto => block.type === 'chart')
  if (charts.length < 2 || charts[0]!.revenueType !== charts[1]!.revenueType) return null
  return { ...charts[0]!, comparisonSeries: charts[1]!.series }
}

/**
 * «Что видит ИИ» (plan §6): what of a tool's rows reaches the model, set per workspace by the
 * owner or an admin. Core applies it to every tool's model view and to record-level facts here,
 * after the tool's own masking; the person still sees everything on the cards.
 */
export type AskModelView = { names: boolean; messages: boolean; amounts: boolean }
export const ASK_MODEL_VIEW_DEFAULT: AskModelView = { names: true, messages: false, amounts: true }
const HIDDEN = '[скрыто]'
const NAME_KEYS = new Set([
  'name',
  'displayName',
  'deal',
  'buyer',
  'payer',
  'contact',
  'company',
  'client',
])
/** Tools whose `title` is a person or a client, not a task or a report. */
const NAME_TITLE_TOOLS = new Set(['inbox.list', 'leads.list'])
const MESSAGE_KEYS = new Set([
  'text',
  'body',
  'message',
  'lastMessage',
  'snippet',
  'preview',
  'subject',
  'comment',
])
const AMOUNT_KEYS = new Set([
  'amount',
  'amountMinor',
  'balance',
  'balanceMinor',
  'expectedValueMinor',
  'total',
  'totalMinor',
  'paid',
])
/** Tools that return single records; their amounts are deal and invoice values, not totals. */
const RECORD_TOOLS = new Set([
  'records.search',
  'records.get',
  'deals.stale',
  'reminders.list',
  'payments.top',
  'leads.list',
  'service.tickets',
])

export function applyAskModelView(tool: string, rows: unknown, view: AskModelView): unknown {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).flatMap(([key, item]) => {
        if (!view.messages && MESSAGE_KEYS.has(key)) return []
        if (
          !view.names &&
          (NAME_KEYS.has(key) || (key === 'title' && NAME_TITLE_TOOLS.has(tool))) &&
          item !== null
        )
          return [[key, HIDDEN]]
        if (!view.amounts && RECORD_TOOLS.has(tool) && AMOUNT_KEYS.has(key) && item !== null)
          return [[key, HIDDEN]]
        return [[key, visit(item)]]
      }),
    )
  }
  return visit(rows)
}

export async function runAskAgent(input: {
  question: string
  locale: AskAeraLocale
  role: WorkspaceRole
  at: Date
  executor: AskLoopbackExecutor
  model: AskAgentModel | null
  /** This session's recent assistant answers (newest last). */
  recentAnswers?: readonly string[]
  /**
   * «Спросить про это» (step 9): reads of the entity or metric the question was asked from,
   * already scope-checked by the caller; they run first and the answer is about them.
   */
  about?: { calls: AskPlannedCall[] }
  /** «Что видит ИИ»; the default when the workspace has not set it. */
  modelView?: AskModelView
}): Promise<AskAgentAnswer | null> {
  const view = input.modelView ?? ASK_MODEL_VIEW_DEFAULT
  let route = routeQuestion(input.question, input.at)
  let usedModel = false
  const text = norm(input.question)
  if (!route && input.model && !UNSUPPORTED.test(text) && !WRITE_INTENT.test(text)) {
    try {
      const raw = await input.model.json({
        stage: 'router',
        temperature: 0,
        maxTokens: 120,
        system:
          'Определи тип ответа и домены вопроса владельца бизнеса. Верни JSON {"answerType":"number|list|comparison|trend|table","domains":["money"|"deals"|"tasks"|"chats"|"calendar"|"service"|"marketing"|"leads"|"reminders"|"reports"|"sources"],"periodDays":N}. Пустой domains — если вопрос не про данные кабинета.',
        user: input.question,
      })
      usedModel = true
      const parsed = parseJson(routerOutputSchema, raw)
      if (parsed?.domains.length)
        route = {
          answerType: parsed.answerType,
          domains: parsed.domains,
          period: { days: parsed.periodDays ?? 30 },
          periods: [],
          entities: [],
          mine: false,
        }
    } catch {
      /* the current Ask path answers */
    }
  }
  const about = input.about?.calls ?? []
  if (!route && about.length)
    route = {
      answerType: 'list',
      domains: [],
      period: { days: Math.min(365, Math.max(1, periodOf(text))) },
      periods: [],
      entities: [],
      mine: false,
    }
  if (!route) return null

  const planned = route.domains.length
    ? await plan(route, input.question, input.role, input.model, input.at)
    : { calls: [] as AskPlannedCall[], usedModel: false }
  usedModel ||= planned.usedModel
  planned.calls = [...about, ...planned.calls].slice(0, 4)
  if (!planned.calls.length) return null
  const results = await Promise.all(
    planned.calls.map((call) => input.executor.call(call.tool, call.args)),
  )
  const ok = results.filter((result) => result.state === 'ok' && result.projection)
  if (!ok.length) return null

  let facts: AskFact[] = []
  let blocks: AskBlockDto[] = []
  const limitations: string[] = []
  const data: unknown[] = []
  for (const result of ok) {
    const projection = result.projection!
    const recordAmounts = !view.amounts && RECORD_TOOLS.has(result.tool)
    facts.push(
      ...projection.facts.map((fact) => ({
        ...fact,
        id: '',
        ...(recordAmounts && fact.unit === 'money' ? { modelHidden: true } : {}),
      })),
    )
    blocks.push(...projection.blocks)
    limitations.push(...projection.limitations)
    data.push({
      tool: result.tool,
      rows: applyAskModelView(result.tool, projection.model, view),
      truncated: projection.truncated,
    })
  }
  facts = facts.map((fact, index) => ({ ...fact, id: `f${index + 1}` }))
  if (route.answerType === 'comparison') {
    const paid = facts.filter((fact) => fact.key === facts[0]?.key)
    const card =
      paid.length > 1
        ? comparisonFromFacts(paid[0]!, paid[1]!, input.locale)
        : (() => {
            const previous = facts.find((fact) => fact.key === `${facts[0]?.key}.previous`)
            return previous && facts[0]
              ? comparisonFromFacts(facts[0], previous, input.locale)
              : null
          })()
    const chart = comparisonChart(blocks)
    blocks = [
      ...(card ? [card] : []),
      ...(chart ? [chart] : []),
      ...blocks.filter((block) => block.type !== 'chart' && block.type !== 'metric'),
    ]
  }
  if (!facts.length && !blocks.length) return null

  const recentOpenings = (input.recentAnswers ?? []).slice(-5).map(openingOf).filter(Boolean)
  const composerInput: AskComposerInput = {
    question: input.question,
    answerType: route.answerType,
    locale: input.locale,
    facts,
    blocks,
    data,
    recentOpenings,
  }
  const composed = await compose(composerInput, input.model)
  usedModel ||= composed.source === 'model'
  const assembled = assembleBlocks(composed.output, composerInput, limitations)
  const shape = route.answerType === 'table' ? 'table' : route.answerType
  const followUps = (
    composed.output.followUps?.length
      ? composed.output.followUps
      : followUpsFor(shape, route.domains[0] ?? 'other', input.locale)
  ).slice(0, 4)
  return {
    answer: assembled.text,
    blocks: assembled.blocks,
    followUps,
    route,
    calls: results.map((result) => ({ tool: result.tool, state: result.state })),
    usedModel,
    composer: composed.source,
  }
}

// ── Step 7: internal writes as pending actions (ADR-025, ADR-023) ─────────────────────────────

export type AskWriteIntent =
  | {
      tool: 'tasks.create' | 'reminders.create'
      title: string
      day: number | null
      minutes: number | null
    }
  | { tool: 'deal.move'; dealName: string; stageName: string }
  | { tool: 'notes.create'; dealName: string; body: string }
  | { tool: 'deal.set_amount'; dealName: string; amountMinor: number }
  | {
      tool: 'calendar.create'
      title: string
      day: number | null
      minutes: number | null
      dealName: string | null
    }

const DEAL_MOVE =
  /^\s*(?:переведи|перенеси|передвинь|перемести)\s+сделку\s+[«"]([^»"]{1,120})[»"]\s+(?:на|в)\s+(?:этап\s+)?[«"]?([^»"]{1,80}?)[»"]?[.!]?\s*$/iu
const NOTE =
  /^\s*(?:добавь|оставь|запиши)\s+(?:заметку|комментарий)\s+(?:к|в|по|для)\s+сделк[еиуа]\s+[«"]([^»"]{1,120})[»"]\s*[:—–-]\s*([\s\S]{1,2000})$/iu
const SET_AMOUNT =
  /^\s*(?:поставь|установи|измени|смени|укажи)\s+сумму\s+сделки\s+[«"]([^»"]{1,120})[»"]\s+(?:на\s+)?(\d[\d\s]*(?:[.,]\d{1,2})?)\s*(?:₽|руб\S*|р\.?)?\s*$/iu
const MEETING =
  /^\s*(?:поставь|запланируй|назначь|создай|добавь)\s+(?:встречу|созвон)\s+([\s\S]{1,200})$/iu
const WEEKDAYS = ['воскресень', 'понедельник', 'вторник', 'сред', 'четверг', 'пятниц', 'суббот']
const REMINDER = /^\s*напомни\s+мне\s+([\s\S]{1,300})$/iu
const TASK = /^\s*(?:создай|поставь|добавь)\s+(?:мне\s+)?задачу\s*[:—–-]?\s*([\s\S]{1,300})$/iu
const DAY_WORDS: Record<string, number> = { сегодня: 0, завтра: 1, послезавтра: 2 }
const TIME = /(?:^|\s)(?:в|к|на)\s+(\d{1,2})(?:[:.](\d{2}))?(?=\s|$|[.,!])/u

/** When and what: «завтра в 11», «сегодня к 15:30»; the rest of the text is the title. */
function dueOf(text: string) {
  let rest = text
  let day: number | null = null
  let minutes: number | null = null
  let weekdayIndex = -1
  const dayMatch = /(?<![а-яё])(послезавтра|сегодня|завтра)(?![а-яё])/iu.exec(rest)
  if (dayMatch) {
    day = DAY_WORDS[dayMatch[1]!.toLowerCase()] ?? null
    rest = rest.replace(dayMatch[0], ' ')
  }
  const weekday =
    /(?:^|\s)(?:в|во)\s+(понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)(?=\s|$|[.,!])/iu.exec(
      rest,
    )
  if (weekday && day === null) {
    const wanted = WEEKDAYS.findIndex((stem) => weekday[1]!.toLowerCase().startsWith(stem))
    weekdayIndex = wanted
    rest = rest.replace(weekday[0], ' ')
  }
  const time = TIME.exec(rest)
  if (time) {
    const hours = Number(time[1])
    const mins = Number(time[2] ?? 0)
    if (hours < 24 && mins < 60) {
      minutes = hours * 60 + mins
      rest = rest.replace(time[0], ' ')
    }
  }
  return {
    title: rest
      .replace(/\s+/g, ' ')
      .replace(/^[\s,:—-]+|[\s,.!—-]+$/g, '')
      .trim(),
    day,
    minutes,
    weekday: weekdayIndex,
  }
}

/**
 * The four internal writes Ask may propose. Anything naming an outside system, a client
 * message or a bulk change is not parsed here and keeps the current fail-closed answer.
 */
export function parseAskWriteIntent(message: string): AskWriteIntent | null {
  const move = DEAL_MOVE.exec(message)
  if (move) return { tool: 'deal.move', dealName: move[1]!.trim(), stageName: move[2]!.trim() }
  const note = NOTE.exec(message)
  if (note) return { tool: 'notes.create', dealName: note[1]!.trim(), body: note[2]!.trim() }
  const amount = SET_AMOUNT.exec(message)
  if (amount) {
    const value = Number(amount[2]!.replace(/\s/g, '').replace(',', '.'))
    return Number.isFinite(value) && value >= 0
      ? {
          tool: 'deal.set_amount',
          dealName: amount[1]!.trim(),
          amountMinor: Math.round(value * 100),
        }
      : null
  }
  const meeting = MEETING.exec(message)
  if (meeting) {
    const due = dueOf(meeting[1]!)
    const deal = /[«"]([^»"]{1,120})[»"]/u.exec(meeting[1]!)
    return due.title && due.minutes !== null
      ? {
          tool: 'calendar.create',
          title: `${/встреч/iu.test(message) ? 'Встреча' : 'Созвон'} ${due.title}`.slice(0, 200),
          day: due.day ?? (due.weekday >= 0 ? -1 - due.weekday : null),
          minutes: due.minutes,
          dealName: deal ? deal[1]!.trim() : null,
        }
      : null
  }
  const reminder = REMINDER.exec(message)
  if (reminder) {
    const due = dueOf(reminder[1]!)
    return due.title
      ? { tool: 'reminders.create', title: due.title, day: due.day, minutes: due.minutes }
      : null
  }
  const task = TASK.exec(message)
  if (task) {
    const due = dueOf(task[1]!)
    return due.title
      ? { tool: 'tasks.create', title: due.title, day: due.day, minutes: due.minutes }
      : null
  }
  return null
}

export type AskActionProposal = {
  tool: AskWriteIntent['tool'] | 'inbox.reply' | 'reminders.send' | 'broadcast.draft'
  args: Record<string, unknown>
  preview: {
    title: string
    changes: Array<{ field: string; before: string | null; after: string }>
    target: { label: string; href: string | null } | null
    consequence: string
    message?: {
      channel: string
      subject: string | null
      text: string
      to: Array<{ label: string; detail: string | null }>
      excluded: number
    }
  }
  editable: Array<{ key: 'title' | 'dueAt' | 'body' | 'stage'; label: string; value: string }>
}

/** Days until the next given weekday (0 = Sunday) from the workspace's local today; 7 if today. */
function daysUntil(at: Date, weekday: number, timeZone: string): number {
  const today = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(at)
  const index = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(today)
  return (weekday - index + 7) % 7 || 7
}

const ACTION_TTL_MS = 30 * 60_000
export const askActionTtlMs = () => ACTION_TTL_MS

/** Local wall time in the workspace zone → ISO UTC (no DST guesswork: the zone decides). */
export function zonedIso(at: Date, day: number, minutes: number, timeZone: string): string {
  const local = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(at.getTime() + day * 86_400_000))
  const guess = Date.parse(`${local}T00:00:00.000Z`) + minutes * 60_000
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(new Date(guess))
      .map((part) => [part.type, part.value]),
  )
  const shown = Date.parse(
    `${parts['year']}-${parts['month']}-${parts['day']}T${parts['hour']}:${parts['minute']}:00.000Z`,
  )
  return new Date(guess - (shown - guess)).toISOString()
}

const when = (iso: string, timeZone: string, locale: AskAeraLocale) =>
  new Intl.DateTimeFormat(locale === 'ru' ? 'ru-RU' : 'en-US', {
    timeZone,
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(iso))

type DealRow = { id: string; name: string; stageId: string; pipelineId: string; version: number }

/** One deal the person can see, found by its name through the scoped search route. */
async function findDeal(
  executor: AskLoopbackExecutor,
  name: string,
  locale: AskAeraLocale,
): Promise<DealRow | { error: string }> {
  const found = await executor.call('records.search', { object: 'deal', q: name, limit: 5 })
  if (found.state !== 'ok')
    return { error: locale === 'ru' ? 'Не удалось прочитать сделки.' : 'Could not read deals.' }
  const items = ((found.raw as { items?: unknown[] })?.items ?? []) as Array<
    Record<string, unknown>
  >
  const deals = items.flatMap((item) =>
    typeof item['id'] === 'string' && typeof item['name'] === 'string'
      ? [
          {
            id: item['id'],
            name: item['name'],
            stageId: String(item['stageId'] ?? ''),
            pipelineId: String(item['pipelineId'] ?? ''),
            version: Number(item['version'] ?? 0),
          },
        ]
      : [],
  )
  const exact = deals.filter((deal) => deal.name.toLowerCase() === name.toLowerCase())
  const pick = exact.length === 1 ? exact[0] : deals.length === 1 ? deals[0] : undefined
  if (pick) return pick
  if (!deals.length)
    return {
      error:
        locale === 'ru'
          ? `Сделку «${name}» не нашла среди доступных вам.`
          : `No deal «${name}» among those you can see.`,
    }
  return {
    error:
      (locale === 'ru' ? 'Нашлось несколько сделок: ' : 'Several deals match: ') +
      deals.map((deal) => `«${deal.name}»`).join(', ') +
      (locale === 'ru' ? '. Уточните название.' : '. Please name one.'),
  }
}

async function stageOf(
  executor: AskLoopbackExecutor,
  pipelineId: string,
  wanted: { id?: string; name?: string },
) {
  const result = await executor.call('deals.pipelines', {})
  const pipelines = ((result.raw as { pipelines?: unknown[] })?.pipelines ?? []) as Array<
    Record<string, unknown>
  >
  const stages = (
    (pipelines.find((pipeline) => pipeline['id'] === pipelineId)?.['stages'] ?? []) as Array<
      Record<string, unknown>
    >
  ).map((stage) => ({
    id: String(stage['id']),
    name: String(stage['name']),
  }))
  const name = wanted.name?.toLowerCase()
  const stage = wanted.id
    ? stages.find((item) => item.id === wanted.id)
    : (stages.find((item) => item.name.toLowerCase() === name) ??
      stages.find((item) => name && item.name.toLowerCase().startsWith(name)))
  return { stage: stage ?? null, stages }
}

/**
 * Turns an intent into server-normalised arguments and an exact before/after preview. Reads go
 * through the same scoped routes as every Ask read; nothing is written here.
 */
export async function proposeAskAction(input: {
  intent: AskWriteIntent
  executor: AskLoopbackExecutor
  at: Date
  timeZone: string
  locale: AskAeraLocale
}): Promise<AskActionProposal | { error: string }> {
  const { intent, executor, at, timeZone, locale } = input
  const ru = (a: string, b: string) => (locale === 'ru' ? a : b)
  if (intent.tool === 'tasks.create' || intent.tool === 'reminders.create') {
    const reminder = intent.tool === 'reminders.create'
    // A reminder needs a moment; with none named it is tomorrow at 10:00, shown and editable.
    // A time without a day is today, or tomorrow when that time has already passed.
    const minutes = intent.minutes ?? (intent.day !== null || reminder ? 10 * 60 : null)
    let dueAt: string | null = null
    if (minutes !== null) {
      const day = intent.day ?? (intent.minutes === null ? 1 : 0)
      dueAt = zonedIso(at, day, minutes, timeZone)
      if (intent.day === null && Date.parse(dueAt) <= at.getTime())
        dueAt = zonedIso(at, day + 1, minutes, timeZone)
    }
    if (dueAt && Date.parse(dueAt) <= at.getTime())
      return {
        error: ru('Это время уже прошло. Укажите другое.', 'That time has passed. Pick another.'),
      }
    return {
      tool: intent.tool,
      args: { title: intent.title.slice(0, 300), ...(dueAt ? { dueAt } : {}) },
      preview: {
        title: reminder
          ? ru('Создать напоминание', 'Create a reminder')
          : ru('Создать задачу', 'Create a task'),
        changes: [
          { field: ru('Задача', 'Task'), before: null, after: intent.title.slice(0, 300) },
          ...(dueAt
            ? [{ field: ru('Срок', 'Due'), before: null, after: when(dueAt, timeZone, locale) }]
            : []),
          ...(reminder
            ? [
                {
                  field: ru('Напоминание', 'Reminder'),
                  before: null,
                  after: ru('в срок задачи', 'at the due time'),
                },
              ]
            : []),
        ],
        target: null,
        consequence: ru('Задача появится в «Задачах» на вас.', 'The task appears in your Tasks.'),
      },
      editable: [
        { key: 'title', label: ru('Задача', 'Task'), value: intent.title.slice(0, 300) },
        ...(dueAt ? [{ key: 'dueAt' as const, label: ru('Срок', 'Due'), value: dueAt }] : []),
      ],
    }
  }
  if (intent.tool === 'calendar.create') {
    // «в четверг» is stored as -1 - weekday; it becomes the next such day in the workspace zone.
    const day =
      intent.day === null
        ? 0
        : intent.day < 0
          ? daysUntil(at, -1 - intent.day, timeZone)
          : intent.day
    const startsAt = zonedIso(at, day, intent.minutes ?? 10 * 60, timeZone)
    if (Date.parse(startsAt) <= at.getTime())
      return {
        error: ru('Это время уже прошло. Укажите другое.', 'That time has passed. Pick another.'),
      }
    const endsAt = new Date(Date.parse(startsAt) + 60 * 60_000).toISOString()
    const deal = intent.dealName ? await findDeal(executor, intent.dealName, locale) : null
    const linked = deal && !('error' in deal) ? deal : null
    return {
      tool: 'calendar.create',
      args: { title: intent.title, startsAt, endsAt, ...(linked ? { dealId: linked.id } : {}) },
      preview: {
        title: ru('Поставить встречу в календарь', 'Add a meeting to the calendar'),
        changes: [
          { field: ru('Встреча', 'Meeting'), before: null, after: intent.title },
          { field: ru('Когда', 'When'), before: null, after: when(startsAt, timeZone, locale) },
        ],
        target: linked
          ? { label: linked.name, href: `/work/records/deal/${encodeURIComponent(linked.id)}` }
          : null,
        consequence: ru(
          'Встреча появится только в вашем календаре; приглашение клиенту не отправляется.',
          'The meeting appears in your calendar only; no invitation is sent.',
        ),
      },
      editable: [
        { key: 'title', label: ru('Встреча', 'Meeting'), value: intent.title },
        { key: 'dueAt', label: ru('Когда', 'When'), value: startsAt },
      ],
    }
  }
  // The task and calendar branches returned above; the rest all name a deal.
  const dealIntent = intent as Exclude<
    AskWriteIntent,
    { tool: 'tasks.create' | 'reminders.create' | 'calendar.create' }
  >
  const deal = await findDeal(executor, dealIntent.dealName, locale)
  if ('error' in deal) return deal
  const target = { label: deal.name, href: `/work/records/deal/${encodeURIComponent(deal.id)}` }
  if (dealIntent.tool === 'deal.set_amount') {
    const raw = await executor.call('records.get', { object: 'deal', id: deal.id })
    const record = ((raw.raw as { record?: Record<string, unknown> })?.record ?? {}) as Record<
      string,
      unknown
    >
    const currency = typeof record['currency'] === 'string' ? record['currency'] : 'RUB'
    const money = (minor: unknown) =>
      typeof minor === 'number'
        ? new Intl.NumberFormat(locale === 'ru' ? 'ru-RU' : 'en-US', {
            style: 'currency',
            currency,
            maximumFractionDigits: 0,
          }).format(minor / 100)
        : null
    return {
      tool: 'deal.set_amount',
      args: { dealId: deal.id, amountMinor: dealIntent.amountMinor, expectedVersion: deal.version },
      preview: {
        title: ru('Изменить сумму сделки', 'Change the deal value'),
        changes: [
          {
            field: ru('Сумма сделки', 'Deal value'),
            before: money(record['amountMinor']),
            after: money(dealIntent.amountMinor)!,
          },
        ],
        target,
        consequence: ru(
          'Сумма сделки — это не оплата; выручка не меняется.',
          'A deal value is not a payment; revenue does not change.',
        ),
      },
      editable: [],
    }
  }
  if (dealIntent.tool === 'notes.create')
    return {
      tool: 'notes.create',
      args: { dealId: deal.id, body: dealIntent.body.slice(0, 2000) },
      preview: {
        title: ru('Добавить заметку к сделке', 'Add a note to the deal'),
        changes: [
          { field: ru('Заметка', 'Note'), before: null, after: dealIntent.body.slice(0, 2000) },
        ],
        target,
        consequence: ru(
          'Заметка появится в ленте сделки.',
          'The note appears on the deal timeline.',
        ),
      },
      editable: [
        { key: 'body', label: ru('Заметка', 'Note'), value: dealIntent.body.slice(0, 2000) },
      ],
    }
  const { stage, stages } = await stageOf(executor, deal.pipelineId, { name: dealIntent.stageName })
  const current = stages.find((item) => item.id === deal.stageId)
  if (!stage)
    return {
      error:
        ru(
          `Этапа «${dealIntent.stageName}» нет в воронке сделки. Этапы: `,
          `No stage «${dealIntent.stageName}». Stages: `,
        ) + stages.map((item) => `«${item.name}»`).join(', '),
    }
  if (stage.id === deal.stageId)
    return {
      error: ru(`Сделка уже на этапе «${stage.name}».`, `The deal is already at «${stage.name}».`),
    }
  return {
    tool: 'deal.move',
    args: {
      dealId: deal.id,
      stageId: stage.id,
      fromStageId: deal.stageId,
      expectedVersion: deal.version,
      pipelineId: deal.pipelineId,
    },
    preview: {
      title: ru('Перевести сделку на другой этап', 'Move the deal to another stage'),
      changes: [{ field: ru('Этап', 'Stage'), before: current?.name ?? null, after: stage.name }],
      target,
      consequence: ru(
        'Сработают автоматизации этапа, если они настроены.',
        'Stage automations run if any are set up.',
      ),
    },
    editable: [{ key: 'stage', label: ru('Этап', 'Stage'), value: stage.name }],
  }
}

/** A revised proposal from the old arguments and the person's edits (a new hash, a new id). */
export async function reviseAskAction(input: {
  tool: AskWriteIntent['tool']
  args: Record<string, unknown>
  patch: Record<string, unknown>
  executor: AskLoopbackExecutor
  at: Date
  timeZone: string
  locale: AskAeraLocale
}): Promise<AskActionProposal | { error: string }> {
  const { tool, args, patch, locale } = input
  const text = (key: string, max: number) => {
    const value = patch[key]
    return typeof value === 'string' && value.trim() && value.length <= max ? value.trim() : null
  }
  const bad = { error: locale === 'ru' ? 'Изменения не подходят.' : 'These changes are not valid.' }
  if (Object.keys(patch).some((key) => !['title', 'dueAt', 'body', 'stage'].includes(key)))
    return bad
  if (tool === 'tasks.create' || tool === 'reminders.create') {
    const title = patch['title'] === undefined ? String(args['title']) : text('title', 300)
    const dueRaw =
      patch['dueAt'] === undefined ? (args['dueAt'] as string | undefined) : text('dueAt', 40)
    if (!title || (patch['dueAt'] !== undefined && (!dueRaw || Number.isNaN(Date.parse(dueRaw)))))
      return bad
    const dueAt = dueRaw ? new Date(dueRaw).toISOString() : null
    if (dueAt && Date.parse(dueAt) <= input.at.getTime()) return bad
    if (tool === 'reminders.create' && !dueAt) return bad
    const proposal = await proposeAskAction({
      intent: { tool, title, day: null, minutes: null },
      executor: input.executor,
      at: input.at,
      timeZone: input.timeZone,
      locale,
    })
    if ('error' in proposal) return proposal
    const ru = (a: string, b: string) => (locale === 'ru' ? a : b)
    return {
      ...proposal,
      args: { title, ...(dueAt ? { dueAt } : {}) },
      preview: {
        ...proposal.preview,
        changes: [
          { field: ru('Задача', 'Task'), before: null, after: title },
          ...(dueAt
            ? [
                {
                  field: ru('Срок', 'Due'),
                  before: null,
                  after: when(dueAt, input.timeZone, locale),
                },
              ]
            : []),
          ...proposal.preview.changes.filter(
            (change) => change.field === ru('Напоминание', 'Reminder'),
          ),
        ],
      },
      editable: [
        { key: 'title', label: ru('Задача', 'Task'), value: title },
        ...(dueAt ? [{ key: 'dueAt' as const, label: ru('Срок', 'Due'), value: dueAt }] : []),
      ],
    }
  }
  if (tool === 'calendar.create') {
    const title = patch['title'] === undefined ? String(args['title']) : text('title', 200)
    const startRaw = patch['dueAt'] === undefined ? String(args['startsAt']) : text('dueAt', 40)
    if (!title || !startRaw || Number.isNaN(Date.parse(startRaw))) return bad
    const startsAt = new Date(startRaw).toISOString()
    if (Date.parse(startsAt) <= input.at.getTime()) return bad
    const endsAt = new Date(Date.parse(startsAt) + 60 * 60_000).toISOString()
    const ru = (a: string, b: string) => (locale === 'ru' ? a : b)
    return {
      tool,
      args: { ...args, title, startsAt, endsAt },
      preview: {
        title: ru('Поставить встречу в календарь', 'Add a meeting to the calendar'),
        changes: [
          { field: ru('Встреча', 'Meeting'), before: null, after: title },
          {
            field: ru('Когда', 'When'),
            before: null,
            after: when(startsAt, input.timeZone, locale),
          },
        ],
        target: null,
        consequence: ru(
          'Встреча появится только в вашем календаре; приглашение клиенту не отправляется.',
          'The meeting appears in your calendar only; no invitation is sent.',
        ),
      },
      editable: [
        { key: 'title', label: ru('Встреча', 'Meeting'), value: title },
        { key: 'dueAt', label: ru('Когда', 'When'), value: startsAt },
      ],
    }
  }
  if (tool === 'deal.set_amount') return bad
  if (tool === 'notes.create') {
    const body = text('body', 2000)
    if (!body) return bad
    return {
      tool,
      args: { dealId: args['dealId'], body },
      preview: {
        title: locale === 'ru' ? 'Добавить заметку к сделке' : 'Add a note to the deal',
        changes: [{ field: locale === 'ru' ? 'Заметка' : 'Note', before: null, after: body }],
        target: null,
        consequence:
          locale === 'ru'
            ? 'Заметка появится в ленте сделки.'
            : 'The note appears on the deal timeline.',
      },
      editable: [{ key: 'body', label: locale === 'ru' ? 'Заметка' : 'Note', value: body }],
    }
  }
  const stageName = text('stage', 80)
  if (!stageName) return bad
  const { stage, stages } = await stageOf(input.executor, String(args['pipelineId']), {
    name: stageName,
  })
  if (!stage) return bad
  const before = stages.find((item) => item.id === args['fromStageId'])
  return {
    tool,
    args: { ...args, stageId: stage.id },
    preview: {
      title: locale === 'ru' ? 'Перевести сделку на другой этап' : 'Move the deal to another stage',
      changes: [
        {
          field: locale === 'ru' ? 'Этап' : 'Stage',
          before: before?.name ?? null,
          after: stage.name,
        },
      ],
      target: null,
      consequence:
        locale === 'ru'
          ? 'Сработают автоматизации этапа, если они настроены.'
          : 'Stage automations run if any are set up.',
    },
    editable: [{ key: 'stage', label: locale === 'ru' ? 'Этап' : 'Stage', value: stage.name }],
  }
}

// ── Step 8: messages to clients (T2) and broadcast drafts (ADR-025, ADR-023) ─────────────────

export type AskSendIntent =
  | { tool: 'inbox.reply'; target: 'latest' | 'awaiting' | { contact: string }; text: string }
  | { tool: 'reminders.send'; minDaysOverdue: number }
  | {
      tool: 'broadcast.draft'
      audience: string
      text: string | null
      channel: 'email' | 'any_chat'
    }
  /** «Запусти рассылку»: never proposed; a broadcast starts only from «Маркетинг». */
  | { tool: 'broadcast.start' }

/** The exact text that will be sent: first letter capital, a full stop when none. */
const sentence = (value: string) => {
  const text = value.trim().replace(/\s+/g, ' ')
  const first = text.charAt(0).toUpperCase() + text.slice(1)
  return /[.!?…»"]$/u.test(first) ? first : `${first}.`
}

const REPLY_LATEST =
  /^\s*(?:ответь|напиши)\s+(?:клиенту\s+)?(?:в|из)\s+последн\S+\s+(?:чат\S*|диалог\S*|переписк\S*)\s*[,:—-]?\s*(?:что\s+)?([\s\S]{2,1000})$/iu
const REPLY_AWAITING =
  /^\s*(?:ответь|напиши)\s+(?:всем|клиентам)\s*,?\s*(?:кто|которые|кому)\s+(?:жд[её]т|ждут|ожида\S*)\s+ответа\s*[,:—-]?\s*(?:что\s+)?([\s\S]{2,1000})$/iu
const REPLY_CONTACT =
  /^\s*(?:ответь|напиши)\s+клиенту\s+[«"]([^»"]{1,120})[»"]\s*[,:—-]?\s*(?:что\s+)?([\s\S]{2,1000})$/iu
const REMIND_PAYMENT = /^\s*напомни\s+(?:об|про)\s+оплат\S*\s*([\s\S]{0,200})$/iu
const BROADCAST_START = /(?:запусти|отправь|разошли|начни)\s+(?:эту\s+)?рассылк/iu
const BROADCAST_DRAFT =
  /^\s*(?:подготовь|создай|сделай|составь|набросай)\s+(?:черновик\s+)?рассылк\S*\s*([\s\S]{0,300})$/iu

export function parseAskSendIntent(message: string): AskSendIntent | null {
  if (BROADCAST_START.test(message)) return { tool: 'broadcast.start' }
  const contact = REPLY_CONTACT.exec(message)
  if (contact)
    return {
      tool: 'inbox.reply',
      target: { contact: contact[1]!.trim() },
      text: sentence(contact[2]!),
    }
  const latest = REPLY_LATEST.exec(message)
  if (latest) return { tool: 'inbox.reply', target: 'latest', text: sentence(latest[1]!) }
  const awaiting = REPLY_AWAITING.exec(message)
  if (awaiting) return { tool: 'inbox.reply', target: 'awaiting', text: sentence(awaiting[1]!) }
  const remind = REMIND_PAYMENT.exec(message)
  if (remind) {
    const rest = remind[1]!.toLowerCase()
    const days = /(\d{1,3})\s*(?:дн|день|дня)/u.exec(rest)
    const minDaysOverdue = days
      ? Number(days[1])
      : /недел/u.test(rest)
        ? 7
        : /месяц/u.test(rest)
          ? 30
          : 1
    return { tool: 'reminders.send', minDaysOverdue }
  }
  const draft = BROADCAST_DRAFT.exec(message)
  if (draft) {
    const [audience, text] = draft[1]!.split(/[:—]\s*/u, 2) as [string, string | undefined]
    return {
      tool: 'broadcast.draft',
      audience: audience.trim(),
      text: text?.trim() ? sentence(text) : null,
      channel: /чат|мессендж|whatsapp|telegram|телеграм/iu.test(message) ? 'any_chat' : 'email',
    }
  }
  return null
}

export type AskSendProposal = AskActionProposal & { risk: 'T1' | 'T2' }

const SEND_TTL_MS = 10 * 60_000
/** T2 cards expire after 10 minutes; drafts and internal writes after 30. */
export const askActionTtlFor = (risk: 'T1' | 'T2') => (risk === 'T2' ? SEND_TTL_MS : ACTION_TTL_MS)

type Conversation = {
  id: string
  title: string
  contactId: string | null
  channelName: string | null
  lastMessageAt: string
  status: string
}

/**
 * Resolves recipients through the scoped read routes, checks the record scope of every one,
 * refuses more than 20 and shows the exact text. Nothing is sent here.
 */
export async function proposeAskSend(input: {
  intent: Exclude<AskSendIntent, { tool: 'broadcast.start' }>
  executor: AskLoopbackExecutor
  scope: (
    contactIds: string[],
    objectType?: 'contact' | 'company',
  ) => Promise<{ allowed: Set<string>; scope: 'all' | 'owned' | 'none' }>
  maxRecipients: number
  locale: AskAeraLocale
}): Promise<AskSendProposal | { error: string }> {
  const { intent, executor, locale } = input
  const ru = (a: string, b: string) => (locale === 'ru' ? a : b)
  const tooMany = (count: number) => ({
    error: ru(
      `Получателей ${count}, а за одно подтверждение можно написать не больше ${input.maxRecipients}. Сузьте запрос.`,
      `${count} recipients; one confirmation reaches at most ${input.maxRecipients}. Narrow the request.`,
    ),
  })
  if (intent.tool === 'broadcast.draft') {
    const name = (
      intent.audience
        ? `${ru('Рассылка', 'Broadcast')}: ${intent.audience}`
        : ru('Рассылка из Ask AERA', 'Broadcast from Ask AERA')
    ).slice(0, 120)
    const text =
      intent.text ??
      ru(
        'Здравствуйте! Давно не виделись — у нас есть новости и предложения для вас. Ответьте на это сообщение, и мы всё расскажем.',
        'Hello! It has been a while — we have news and offers for you. Reply to this message and we will tell you more.',
      )
    return {
      tool: 'broadcast.draft',
      risk: 'T1',
      args: {
        name,
        channel: intent.channel,
        text,
        ...(intent.channel === 'email' ? { subject: name } : {}),
      },
      preview: {
        title: ru('Сохранить черновик рассылки', 'Save a broadcast draft'),
        changes: [{ field: ru('Название', 'Name'), before: null, after: name }],
        target: { label: ru('Маркетинг → Рассылки', 'Marketing → Broadcasts'), href: '/marketing' },
        consequence: ru(
          'Это только черновик: никому не отправляется. Аудиторию и запуск выбираете в «Маркетинге».',
          'Only a draft: nothing is sent. Pick the audience and start it in Marketing.',
        ),
        message: {
          channel: intent.channel,
          subject: intent.channel === 'email' ? name : null,
          text,
          to: [],
          excluded: 0,
        },
      } as AskActionProposal['preview'],
      editable: [{ key: 'body', label: ru('Текст', 'Text'), value: text }],
    }
  }
  if (intent.tool === 'reminders.send') {
    const list = await executor.call('reminders.list', {})
    if (list.state === 'denied')
      return { error: ru('У вашей роли нет доступа к счетам.', 'Your role cannot read invoices.') }
    const raw = (list.raw ?? {}) as {
      due?: Array<Record<string, unknown>>
      sendingAvailable?: boolean
    }
    if (raw.sendingAvailable !== true)
      return {
        error: ru(
          'Почта для напоминаний не подключена — отправить нечем.',
          'No mail channel for reminders is connected.',
        ),
      }
    const due = (raw.due ?? []).filter(
      (item) => Number(item['daysOverdue'] ?? 0) >= intent.minDaysOverdue,
    )
    // Record scope per recipient: the invoice's client (contact, else company); an invoice
    // linked to no client needs access to every client.
    const idOf = (item: Record<string, unknown>, key: string) =>
      typeof item[key] === 'string' ? (item[key] as string) : null
    const contacts = await input.scope(
      due.flatMap((item) => (idOf(item, 'contactId') ? [idOf(item, 'contactId')!] : [])),
      'contact',
    )
    const companies = await input.scope(
      due.flatMap((item) =>
        !idOf(item, 'contactId') && idOf(item, 'companyId') ? [idOf(item, 'companyId')!] : [],
      ),
      'company',
    )
    const inScope = due.filter((item) => {
      const contactId = idOf(item, 'contactId')
      const companyId = idOf(item, 'companyId')
      if (contactId) return contacts.allowed.has(contactId)
      if (companyId) return companies.allowed.has(companyId)
      return contacts.scope === 'all'
    })
    if (due.length && !inScope.length)
      return {
        error: ru(
          'Эти клиенты вне вашего доступа — напоминать им нельзя.',
          'These clients are outside your access.',
        ),
      }
    const ready = inScope.filter(
      (item) => item['blockedBy'] === null || item['blockedBy'] === undefined,
    )
    if (!ready.length)
      return {
        error: ru(
          'Некому напоминать: подходящих счетов с почтой покупателя нет.',
          'Nobody to remind: no matching invoices with a buyer e-mail.',
        ),
      }
    if (ready.length > input.maxRecipients) return tooMany(ready.length)
    const subject = ru('Напоминание об оплате счёта', 'Payment reminder')
    const text = ru(
      'Здравствуйте! Напоминаем, что срок оплаты счёта прошёл. Если оплата уже отправлена, просто не обращайте внимания на это письмо. Спасибо!',
      'Hello! This is a reminder that the invoice is past due. If you have already paid, please ignore this message. Thank you!',
    )
    return {
      tool: 'reminders.send',
      risk: 'T2',
      args: {
        invoiceIds: ready.map((item) => String(item['invoiceId'])),
        recipients: ready.map((item) => ({
          contactId: idOf(item, 'contactId'),
          companyId: idOf(item, 'companyId'),
        })),
        subject,
        text,
      },
      preview: {
        title: ru('Отправить напоминания об оплате', 'Send payment reminders'),
        // The recipients and the exact text are in `message`; no separate count row.
        changes: [],
        target: null,
        consequence: ru(
          'Письма уйдут клиентам сразу после «Да». Отменить отправку будет нельзя.',
          'E-mails go out right after «Yes». They cannot be recalled.',
        ),
        message: {
          channel: 'email',
          subject,
          text,
          to: ready.map((item) => ({
            label: `${String(item['buyerName'] ?? '—')}${item['number'] ? ` · № ${item['number']}` : ''}`,
            detail: typeof item['buyerEmail'] === 'string' ? item['buyerEmail'] : null,
          })),
          excluded: due.length - ready.length,
        },
      } as AskActionProposal['preview'],
      editable: [{ key: 'body', label: ru('Текст письма', 'E-mail text'), value: text }],
    }
  }
  // inbox.reply
  const query = intent.target === 'awaiting' ? { attention: 'reply', limit: 25 } : { limit: 25 }
  const list = await executor.call('inbox.list', query)
  if (list.state === 'denied')
    return { error: ru('У вашей роли нет доступа к чатам.', 'Your role cannot read chats.') }
  const raw = (list.raw ?? {}) as {
    conversations?: Array<Record<string, unknown>>
    channels?: number
  }
  if (!raw.channels)
    return {
      error: ru(
        'Не подключён ни один канал сообщений — ответить некуда.',
        'No messaging channel is connected.',
      ),
    }
  let chats: Conversation[] = (raw.conversations ?? []).map((row) => ({
    id: String(row['id']),
    title: String(row['displayName'] ?? row['title'] ?? '—'),
    contactId: typeof row['contactId'] === 'string' ? row['contactId'] : null,
    channelName: typeof row['channelName'] === 'string' ? row['channelName'] : null,
    lastMessageAt: String(row['lastMessageAt'] ?? ''),
    status: String(row['status'] ?? 'open'),
  }))
  if (typeof intent.target === 'object') {
    const found = await executor.call('records.search', {
      object: 'contact',
      q: intent.target.contact,
      limit: 5,
    })
    const ids = new Set(
      ((found.raw as { items?: Array<{ id?: string }> })?.items ?? []).flatMap((item) =>
        item.id ? [item.id] : [],
      ),
    )
    chats = chats.filter((chat) => chat.contactId && ids.has(chat.contactId)).slice(0, 1)
  } else if (intent.target === 'latest') {
    chats = [...chats].sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt)).slice(0, 1)
  }
  if (!chats.length)
    return { error: ru('Подходящих диалогов не нашла.', 'No matching conversations found.') }
  if (intent.target === 'awaiting' && (raw.conversations?.length ?? 0) >= 25)
    return tooMany(raw.conversations!.length)
  if (chats.length > input.maxRecipients) return tooMany(chats.length)
  // Record scope for every recipient; a chat without a client record needs access to all.
  const { allowed, scope } = await input.scope(
    chats.flatMap((chat) => (chat.contactId ? [chat.contactId] : [])),
  )
  const inScope = chats.filter((chat) =>
    chat.contactId ? allowed.has(chat.contactId) : scope === 'all',
  )
  if (!inScope.length)
    return {
      error: ru(
        'Эти клиенты вне вашего доступа — написать им нельзя.',
        'These clients are outside your access.',
      ),
    }
  return {
    tool: 'inbox.reply',
    risk: 'T2',
    args: {
      conversationIds: inScope.map((chat) => chat.id),
      contactIds: inScope.map((chat) => chat.contactId),
      text: intent.text,
    },
    preview: {
      title: ru('Отправить сообщение клиентам', 'Send a message to clients'),
      // The recipients and the exact text are in `message`; no separate count row.
      changes: [],
      target: null,
      consequence: ru(
        'Сообщение уйдёт клиентам сразу после «Да». Отозвать его будет нельзя.',
        'The message goes out right after «Yes» and cannot be recalled.',
      ),
      message: {
        channel: 'chat',
        subject: null,
        text: intent.text,
        to: inScope.map((chat) => ({ label: chat.title, detail: chat.channelName })),
        excluded: chats.length - inScope.length,
      },
    } as AskActionProposal['preview'],
    editable: [{ key: 'body', label: ru('Текст сообщения', 'Message text'), value: intent.text }],
  }
}
