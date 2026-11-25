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

export async function runAskAgent(input: {
  question: string
  locale: AskAeraLocale
  role: WorkspaceRole
  at: Date
  executor: AskLoopbackExecutor
  model: AskAgentModel | null
  /** This session's recent assistant answers (newest last). */
  recentAnswers?: readonly string[]
}): Promise<AskAgentAnswer | null> {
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
  if (!route) return null

  const planned = await plan(route, input.question, input.role, input.model, input.at)
  usedModel ||= planned.usedModel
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
    facts.push(...projection.facts.map((fact) => ({ ...fact, id: '' })))
    blocks.push(...projection.blocks)
    limitations.push(...projection.limitations)
    data.push({ tool: result.tool, rows: projection.model, truncated: projection.truncated })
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
