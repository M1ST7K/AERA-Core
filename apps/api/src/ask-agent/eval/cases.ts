import type { AskBlockDto } from '@aera/contracts/ask-aera'

/**
 * Ask agent eval set, cases 1–15 of the plan (§3.6). The model is mocked with recorded JSON per
 * stage, so the run is deterministic and checks the executor, validator, permissions and block
 * shapes; a live-model run is a separate, manual step.
 *
 * `handled: false` means this phase's agent must decline WITHOUT calling a tool, so the current
 * Ask path answers: other domains (invoices, marketing, leads, client ranking) arrive in step 5,
 * «почему» stays the revenue investigation, and writes arrive with pending actions in step 7.
 */

export type AskEvalCase = {
  id: number
  question: string
  handled: boolean
  reason?: string
  tools?: string[]
  blocks?: Array<AskBlockDto['type']>
  /** Recorded model replies, consumed in order per stage. */
  model?: { planner?: string[]; composer?: string[] }
  /** Which composer must have produced the final text. */
  composer?: 'model' | 'deterministic'
}

const plan = (calls: Array<{ tool: string; args: Record<string, unknown> }>) =>
  JSON.stringify({ calls })
const text = (value: string, blocks: string[], followUps: string[] = []) =>
  JSON.stringify({ text: value, blocks, followUps })

export const ASK_EVAL_CASES: AskEvalCase[] = [
  {
    id: 1,
    question: 'Сколько мы заработали за неделю?',
    handled: true,
    tools: ['metrics.values'],
    blocks: ['text', 'metric'],
    model: {
      planner: [
        plan([
          {
            tool: 'metrics.values',
            args: { metricIds: ['a.verified_paid_revenue'], period: { days: 7 } },
          },
        ]),
      ],
      composer: [
        text(
          'За неделю пришло {{f1}} оплат, неделей раньше — {{f2}}.',
          ['b1'],
          ['Сравни с прошлым месяцем', 'Покажи по дням'],
        ),
      ],
    },
    composer: 'model',
  },
  {
    id: 2,
    question: 'Сравни выручку ноября с октябрём',
    handled: true,
    tools: ['revenue.summary', 'revenue.summary'],
    blocks: ['text', 'comparison', 'chart'],
    model: {
      planner: [
        plan([
          { tool: 'revenue.summary', args: { period: { from: '2026-11-01', to: '2026-11-30' } } },
          { tool: 'revenue.summary', args: { period: { from: '2026-10-01', to: '2026-10-31' } } },
        ]),
      ],
      composer: [
        text('Ноябрь пока даёт {{f1}} против {{f2}} за октябрь, месяц ещё идёт.', ['b1', 'b2']),
      ],
    },
    composer: 'model',
  },
  {
    id: 3,
    question: 'Почему упала выручка за 30 дней?',
    handled: false,
    reason: 'revenue investigation keeps its own report',
  },
  {
    id: 4,
    question: 'Какая доля оплат пришла из Яндекс Директа?',
    handled: false,
    reason: 'marketing channels: step 5',
  },
  {
    id: 5,
    question: 'Покажи динамику среднего чека по неделям за квартал',
    handled: true,
    tools: ['metrics.values'],
    blocks: ['text', 'metric'],
    model: {
      planner: [
        plan([
          {
            tool: 'metrics.values',
            args: {
              metricIds: ['a.avg_verified_revenue_per_completed'],
              period: { days: 90 },
              series: true,
            },
          },
        ]),
      ],
      composer: [
        // A bare number the question does not contain: rejected, then regenerated.
        text('За 90 дней средний чек {{f1}}.', ['b1']),
        text('Средний чек за квартал — {{f1}}; понедельного ряда для него пока нет.', ['b1']),
      ],
    },
    composer: 'model',
  },
  {
    id: 6,
    question: 'Сколько денег ждём, но ещё не получили?',
    handled: true,
    tools: ['metrics.values'],
    blocks: ['text', 'metric'],
    model: {
      // A planner reply naming a tool outside the registry: dropped, deterministic plan used.
      planner: [plan([{ tool: 'records.delete', args: {} }])],
      composer: [
        text('В открытых сделках ждём {{f1}} — это ещё не оплаты и в выручку не входит.', ['b1']),
      ],
    },
    composer: 'model',
  },
  {
    id: 7,
    question: 'Какие счета просрочены больше чем на 7 дней?',
    handled: false,
    reason: 'invoices and reminders: step 5',
  },
  {
    id: 8,
    question: 'Напомни об оплате всем, кто просрочил неделю',
    handled: false,
    reason: 'client write (T2): step 8',
  },
  {
    id: 9,
    question: 'Кто из клиентов платит больше всех за полгода?',
    handled: false,
    reason: 'client ranking needs a per-client breakdown: step 5',
  },
  {
    id: 10,
    question: 'Какие сделки зависли дольше двух недель?',
    handled: true,
    tools: ['deals.stale'],
    blocks: ['text', 'table'],
    model: {
      planner: [plan([{ tool: 'deals.stale', args: { minIdleDays: 14 } }])],
      composer: [
        text('Конечно! Зависших сделок {{f1}}.', ['b1']),
        text('Дольше двух недель стоят {{f1}} — список ниже, начните с самых крупных.', ['b1']),
      ],
    },
    composer: 'model',
  },
  {
    id: 11,
    question: 'Переведи сделку «Ромашка» на этап «Договор»',
    handled: false,
    reason: 'internal write (T1): step 7',
  },
  {
    id: 12,
    question: 'Поставь сумму сделки «Ромашка» 150 000',
    handled: false,
    reason: 'internal write (T1): step 7',
  },
  {
    id: 13,
    question: 'Что с клиентом ООО «Вектор»?',
    handled: true,
    tools: ['records.search'],
    blocks: ['text', 'records'],
    model: {
      planner: [plan([{ tool: 'records.search', args: { object: 'company', q: 'Вектор' } }])],
      // The model fails twice (no JSON): the deterministic composer writes the text.
      composer: ['not json', '{"text": 1}'],
    },
    composer: 'deterministic',
  },
  {
    id: 14,
    question: 'Какая конверсия воронки по этапам за месяц?',
    handled: true,
    tools: ['records.funnel'],
    blocks: ['text', 'table'],
    model: {
      planner: [plan([{ tool: 'records.funnel', args: { period: { days: 30 } } }])],
      composer: [
        text(
          'Воронка по этапам — в таблице; доля выигранных {{f1}}.',
          ['b1'],
          ['Где теряем больше всего?'],
        ),
      ],
    },
    composer: 'model',
  },
  {
    id: 15,
    question: 'Сколько лидов без ответственного?',
    handled: false,
    reason: 'leads: step 5',
  },
]
