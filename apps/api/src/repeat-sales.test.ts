import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let clock: Date
const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${owner}`,
      'content-type': 'application/json',
      'idempotency-key': `k-${Math.random().toString(36).slice(2)}-${Date.now()}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, json: (text ? JSON.parse(text) : null) as Json }
}

beforeEach(async () => {
  clock = new Date('2026-11-13T10:00:00.000Z')
  ctx = await bootstrapDemoApi({ now: () => clock })
  owner = (await ctx.auth.issueSession(DEMO_USER_ID, 'test')).accessToken
})

describe('repeat sales («Покупатели»)', () => {
  it('puts a won client into «Покупатели» once, with the date, amount, contact and a task', async () => {
    const off = await call('GET', '/repeat-sales')
    expect(off.json.repeatSales.enabled).toBe(false)
    const bad = await call('PUT', '/repeat-sales', { enabled: true, intervalDays: 0 })
    expect(bad.status).toBe(400)

    // A deal won before the switch is turned on is not back-filled.
    const pipelines = (await call('GET', '/crm/pipelines')).json
    const sales = (pipelines.pipelines ?? pipelines.items ?? pipelines)[0]
    const won = sales.stages.find((stage: Json) => stage.kind === 'won')
    const open = sales.stages.find((stage: Json) => stage.kind === 'open')
    const contact = (
      await call('POST', '/crm/contacts', { firstName: 'Анна', lastName: 'Смирнова' })
    ).json
    const contactId = (contact.record ?? contact).id
    const makeDeal = async (name: string) => {
      const created = (
        await call('POST', '/crm/deals', {
          name,
          pipelineId: sales.id,
          stageId: open.id,
          amountMinor: 1_200_000,
        })
      ).json
      const deal = created.record ?? created
      await call('POST', '/crm/associations', {
        from: { type: 'deal', id: deal.id },
        to: { type: 'contact', id: contactId },
      })
      return deal
    }
    const early = await makeDeal('Ранняя')
    await call('POST', `/crm/deals/${early.id}/stage`, {
      stageId: won.id,
      expectedVersion: early.version,
    })

    clock = new Date('2026-11-13T10:01:00.000Z')
    const on = await call('PUT', '/repeat-sales', { enabled: true, intervalDays: 45 })
    expect(on.status).toBe(200)
    const buyersId = on.json.repeatSales.pipelineId
    const all = (await call('GET', '/crm/pipelines')).json
    const buyers = (all.pipelines ?? all.items ?? all).find((item: Json) => item.id === buyersId)
    expect(buyers.name).toBe('Покупатели')
    expect(buyers.stages.map((stage: Json) => stage.kind)).toEqual([
      'open',
      'open',
      'open',
      'won',
      'lost',
    ])

    clock = new Date('2026-11-13T10:02:00.000Z')
    const deal = await makeDeal('Кухня')
    await call('POST', `/crm/deals/${deal.id}/stage`, {
      stageId: won.id,
      expectedVersion: deal.version,
    })

    clock = new Date('2026-11-13T10:05:00.000Z')
    expect(await ctx.runRepeatSales(DEMO_WORKSPACE_ID)).toBe(1)
    expect(await ctx.runRepeatSales(DEMO_WORKSPACE_ID)).toBe(0)

    const listed = (await call('GET', `/crm/deals?pipelineId=${buyersId}`)).json
    const items = listed.items ?? listed.records ?? []
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      name: 'Повторная покупка: Анна Смирнова',
      expectedCloseDate: '2026-12-28',
      amountMinor: 1_200_000,
      stageId: buyers.stages[0].id,
    })
    const detail = (await call('GET', `/crm/deals/${items[0].id}`)).json
    expect(JSON.stringify(detail.associations)).toContain(contactId)
  })
})
