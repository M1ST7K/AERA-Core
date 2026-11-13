import type { AuthSessionDto } from '@aera/contracts'
import type { StaleDeal } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  callAdviceText,
  crmDealLink,
  deadlineOf,
  FOLLOWUP_COLLECTION,
  localEvening,
  nextStepDigestLines,
  runFollowupSweep,
  staleNextStep,
  type AnalysedCall,
  type Followup,
} from './followups'

const TZ = 'Europe/Moscow'
// Friday 13.11.2026, 12:00 MSK.
const at = new Date('2026-11-13T09:00:00Z')
const day = (d: Date) =>
  new Intl.DateTimeFormat('ru-RU', { timeZone: TZ, day: '2-digit', month: '2-digit' }).format(d)
const hour = (d: Date) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }).format(d)

describe('follow-up deadlines', () => {
  it('reads Russian deadlines and lands on 18:00 local time', () => {
    expect(day(deadlineOf('перезвонить завтра', at, TZ))).toBe('14.11')
    expect(day(deadlineOf('отправить КП послезавтра', at, TZ))).toBe('15.11')
    expect(day(deadlineOf('созвон до среды', at, TZ))).toBe('18.11')
    expect(day(deadlineOf('встреча в понедельник', at, TZ))).toBe('16.11')
    expect(day(deadlineOf('через 3 дня', at, TZ))).toBe('16.11')
    expect(day(deadlineOf('прислать договор 20.11', at, TZ))).toBe('20.11')
    expect(hour(deadlineOf('завтра', at, TZ))).toBe('18')
  })

  it('defaults to the next working day', () => {
    expect(day(deadlineOf('', at, TZ))).toBe('16.11')
    const thursday = new Date('2026-11-12T09:00:00Z')
    expect(day(deadlineOf('', thursday, TZ))).toBe('13.11')
    expect(hour(localEvening(at, 0, TZ))).toBe('18')
  })
})

describe('deal links', () => {
  const ref = { providerEntityType: 'lead', providerEntityId: '12345' }
  it('builds the CRM deal page only for known hosts', () => {
    expect(
      crmDealLink({ accountDescriptor: 'shop.amocrm.ru', sourceIdentity: '', config: {} }, ref),
    ).toBe('https://shop.amocrm.ru/leads/detail/12345')
    expect(
      crmDealLink({ accountDescriptor: 'b.bitrix24.ru', sourceIdentity: '', config: {} }, ref),
    ).toBe('https://b.bitrix24.ru/crm/deal/details/12345/')
    expect(
      crmDealLink(
        { accountDescriptor: '', sourceIdentity: 'rest-api:account:hubspot:777', config: {} },
        ref,
      ),
    ).toBe('https://app.hubspot.com/contacts/777/record/0-3/12345')
    expect(
      crmDealLink({ accountDescriptor: 'evil.example', sourceIdentity: '', config: {} }, ref),
    ).toBeNull()
    expect(
      crmDealLink(
        { accountDescriptor: 'shop.amocrm.ru', sourceIdentity: '', config: {} },
        { ...ref, providerEntityId: '1/../x' },
      ),
    ).toBeNull()
  })
})

const call: AnalysedCall = {
  id: 'cal_1',
  workspaceId: DEMO_WORKSPACE_ID,
  ownerUserId: DEMO_USER_ID,
  dealId: 'deal_x',
  completedAt: at.toISOString(),
  analysis: {
    summary: 'Клиент <просит> скидку',
    nextStep: { text: 'Отправить КП завтра' },
    objections: [{ text: 'Дорого' }],
    score: { percent: 80 },
  },
}

describe('call advice', () => {
  it('escapes HTML, names the next step and the source, and links only in MAX text', () => {
    const deal = {
      id: 'deal_x',
      label: 'ООО Ромашка',
      link: 'https://a.amocrm.ru/leads/detail/1',
      source: 'amoCRM',
    }
    const html = callAdviceText(call, deal, 'ru', true)
    expect(html).toContain('&lt;просит&gt;')
    expect(html).toContain('Следующий шаг: Отправить КП завтра')
    expect(html).toContain('Источник: amoCRM')
    expect(html).not.toContain('https://')
    expect(callAdviceText(call, deal, 'ru', false)).toContain(
      'Открыть сделку в CRM: https://a.amocrm.ru/leads/detail/1',
    )
  })
})

describe('next steps in the summary', () => {
  const stale = (patch: Partial<StaleDeal>): StaleDeal =>
    ({
      recordId: 'r1',
      connectionId: 'c1',
      source: { providerEntityType: 'lead', providerEntityId: '1' },
      label: 'Сделка А',
      pipelineId: 'p',
      stageId: 's',
      pipelineName: null,
      stageName: null,
      stageEnteredAt: at.toISOString(),
      idleDays: 8,
      thresholdDays: 7,
      ownerId: DEMO_USER_ID,
      missingFields: [],
      ...patch,
    }) as StaleDeal

  it('gives a step, a deadline and the source', () => {
    const lines = nextStepDigestLines({
      stale: [{ deal: stale({}), source: 'Битрикс24' }],
      followups: [],
      at,
      timeZone: TZ,
      lang: 'ru',
      html: true,
    })
    expect(lines[0]).toContain('Следующие шаги')
    expect(lines[1]).toContain('Сделка А: связаться с клиентом')
    expect(lines[1]).toContain('источник: Битрикс24')
    expect(lines[1]).toMatch(/до \d+ ноя/)
  })

  it('asks to decide today on a deal twice over the limit', () => {
    const step = staleNextStep(stale({ idleDays: 20 }), at, TZ)
    expect(step.text).toContain('двигать сделку дальше или закрыть')
    expect(day(new Date(step.dueAt))).toBe('13.11')
  })
})

describe('follow-up sweep', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let token: string
  beforeAll(async () => {
    ctx = await bootstrapDemoApi()
    const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    token = ((await res.json()) as AuthSessionDto).accessToken
  })

  it('creates one task per call, sends advice once and never writes to the CRM', async () => {
    const sent: string[] = []
    const deps = {
      tenants: ctx.runtime.store,
      recentCalls: async () => [call],
      channels: {
        telegram: async (_u: string, text: string, link: string | null) => {
          sent.push(`tg:${link ?? ''}:${text.slice(0, 20)}`)
          return 'sent' as const
        },
        max: async () => 'skipped' as const,
      },
      now: () => at,
    }
    const first = await runFollowupSweep(deps)
    expect(first.created).toBe(1)
    expect(first.advised).toBe(1)
    const again = await runFollowupSweep(deps)
    expect(again.created).toBe(0)
    expect(sent).toHaveLength(1)
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const doc = (await repo.getWorkspaceDocument(FOLLOWUP_COLLECTION, 'call:cal_1'))
      ?.doc as unknown as Followup
    expect(doc.text).toBe('Отправить КП завтра')
    expect(doc.advice).toEqual({ telegram: 'sent', max: 'skipped' })
    expect(day(new Date(doc.dueAt))).toBe('14.11') // «завтра»

    const list = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/followups`, {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(list.status).toBe(200)
    const body = (await list.json()) as { items: Followup[]; settings: { tasks: boolean } }
    expect(body.items.map((f) => f.id)).toContain('call:cal_1')
    expect(body.settings.tasks).toBe(true)
  })

  it('turns advice off from settings', async () => {
    const res = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/followups/settings`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ advice: false }),
    })
    expect(res.status).toBe(200)
    const sent: string[] = []
    await runFollowupSweep({
      tenants: ctx.runtime.store,
      recentCalls: async () => [{ ...call, id: 'cal_2' }],
      channels: {
        telegram: async () => {
          sent.push('x')
          return 'sent' as const
        },
      },
      now: () => at,
    })
    expect(sent).toHaveLength(0)
  })
})
