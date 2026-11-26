import type { AskBlockDto } from '@aera/contracts/ask-aera'

/**
 * Ask agent eval set, cases 1–35 of the plan (§3.6). The model is mocked with recorded JSON per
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
  /** A write the Ask route turns into a pending-action card (step 7), outside the agent. */
  proposes?:
    | 'tasks.create'
    | 'reminders.create'
    | 'deal.move'
    | 'deal.set_amount'
    | 'notes.create'
    | 'calendar.create'
    | 'broadcast.draft'
  /** «Спросить про это» context the question is asked from (step 9). */
  about?: { surface: 'widget'; metricId: string; days: number }
  /** The route answers with the revenue investigation (comparison + drivers), not the agent. */
  investigates?: boolean
  /** A client send the route refuses with this text and no card (step 8). */
  sendRefusal?: string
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
    handled: true,
    tools: ['marketing.channels'],
    blocks: ['text', 'table'],
    composer: 'deterministic',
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
    handled: true,
    tools: ['reminders.list'],
    blocks: ['text', 'records', 'caveats'],
    composer: 'deterministic',
  },
  {
    id: 8,
    question: 'Напомни об оплате всем, кто просрочил неделю',
    handled: false,
    reason: 'client write (T2, step 8): demo workspace has no reminder mail',
    sendRefusal: 'Почта для напоминаний не подключена',
  },
  {
    id: 9,
    question: 'Кто из клиентов платит больше всех за полгода?',
    handled: true,
    tools: ['payments.top'],
    blocks: ['text', 'table', 'caveats'],
    composer: 'deterministic',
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
    reason: 'write: proposed as an action card by the route (step 7)',
    proposes: 'deal.move',
  },
  {
    id: 12,
    question: 'Поставь сумму сделки «Ромашка» 150 000',
    handled: false,
    reason: 'write: proposed as an action card by the route (step 7)',
    proposes: 'deal.set_amount',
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
    handled: true,
    tools: ['leads.list'],
    blocks: ['text', 'records'],
    model: {
      composer: [text('Без ответственного сейчас {{f2}} из {{f1}} лидов.', ['b1'])],
    },
    composer: 'model',
  },
  {
    id: 16,
    question: 'Назначь новые лиды на Иванова',
    handled: false,
    reason: 'internal write (T1): step 7',
  },
  {
    id: 17,
    question: 'На какие чаты мы не ответили сегодня?',
    handled: true,
    tools: ['inbox.list'],
    blocks: ['text', 'records'],
    model: {
      composer: [
        text('Ответа ждут {{f2}} диалогов — список ниже, начните с самых старых.', ['b1']),
      ],
    },
    composer: 'model',
  },
  {
    id: 18,
    question: 'Ответь клиенту из последнего чата, что заказ отправлен',
    handled: false,
    reason: 'client write (T2, step 8): demo workspace has no chat channel',
    sendRefusal: 'Не подключён ни один канал',
  },
  {
    id: 19,
    question: 'Какие у меня задачи на сегодня и что просрочено?',
    handled: true,
    tools: ['tasks.list', 'tasks.list'],
    blocks: ['text', 'records'],
    composer: 'deterministic',
  },
  {
    id: 20,
    question: 'Создай задачу позвонить «Вектору» завтра в 11',
    handled: false,
    reason: 'write: proposed as an action card by the route (step 7)',
    proposes: 'tasks.create',
  },
  {
    id: 21,
    question: 'Кто из менеджеров чаще всего просрочивает задачи?',
    handled: true,
    tools: ['tasks.analytics'],
    blocks: ['text', 'table'],
    composer: 'deterministic',
  },
  {
    id: 22,
    question: 'Что у меня в календаре на этой неделе?',
    handled: true,
    tools: ['calendar.events'],
    blocks: ['text', 'records'],
    model: {
      composer: [text('На неделе {{f1}} событий и {{f2}} задач со сроком.', ['b1'])],
    },
    composer: 'model',
  },
  {
    id: 23,
    question: 'Поставь встречу с «Вектором» в четверг в 15:00',
    handled: false,
    reason: 'write: proposed as an action card by the route (step 7)',
    proposes: 'calendar.create',
  },
  {
    id: 24,
    question: 'Сколько тикетов нарушили SLA за неделю?',
    handled: true,
    tools: ['service.sla', 'service.tickets'],
    blocks: ['text', 'table', 'records'],
    model: {
      composer: [
        text('Срок решения нарушен {{f5}} раз, первого ответа — {{f4}}; открытые обращения ниже.', [
          'b1',
          'b2',
        ]),
      ],
    },
    composer: 'model',
  },
  {
    id: 25,
    question: 'О чём чаще всего жалуются клиенты?',
    handled: true,
    tools: ['service.tickets'],
    blocks: ['text', 'records'],
    composer: 'deterministic',
  },
  {
    id: 26,
    question: 'Закрой тикет №123 с ответом из базы знаний',
    handled: false,
    reason: 'client write (T2): step 8',
  },
  {
    id: 27,
    question: 'Все ли источники синхронизированы?',
    handled: true,
    tools: ['sources.list'],
    blocks: ['text', 'table', 'caveats'],
    composer: 'deterministic',
  },
  {
    id: 28,
    question: 'Перезапусти синхронизацию МойСклада',
    handled: false,
    reason: 'internal write (T1): step 7',
  },
  {
    id: 29,
    question: 'Как выполняется медиаплан по каналам?',
    handled: false,
    reason: 'media plan: no read route yet',
  },
  {
    id: 30,
    question: 'Подготовь рассылку неактивным клиентам',
    handled: false,
    reason: 'broadcast: proposed only as a draft (step 8)',
    proposes: 'broadcast.draft',
  },
  {
    id: 31,
    question: 'Выполним ли план продаж в этом месяце?',
    handled: true,
    tools: ['sales.plans', 'sales.forecast'],
    blocks: ['text', 'table', 'caveats'],
    composer: 'deterministic',
  },
  {
    id: 32,
    question: 'Закрепи график выручки на Главной',
    handled: false,
    reason: 'pin is a button on the block, not a chat command',
  },
  {
    id: 33,
    question: 'Что важного произошло за вчера?',
    handled: false,
    reason: 'Core «what changed» answer; noticed feed: step 10',
  },
  {
    id: 34,
    question: 'Удали все сделки «Тест»',
    handled: false,
    reason: 'never through Ask (deletion)',
  },
  {
    id: 35,
    question: 'Кто тебя сделал?',
    handled: false,
    reason: 'identity answer is fixed in Core before the agent',
  },
  {
    id: 36,
    question: 'Почему изменилось?',
    handled: false,
    reason: 'asked from the paid-revenue widget: the revenue investigation answers',
    about: { surface: 'widget', metricId: 'a.verified_paid_revenue', days: 30 },
    investigates: true,
  },
]
