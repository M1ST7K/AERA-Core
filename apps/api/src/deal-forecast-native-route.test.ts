import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}/crm`

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

beforeEach(async () => {
  ctx = await bootstrapDemoApi({ now: () => new Date('2026-10-31T12:00:00.000Z') })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

describe('native CRM forecast API', () => {
  it('uses the stage category and probability configured by the owner', async () => {
    const pipelines = await call('GET', '/pipelines')
    expect(pipelines.status).toBe(200)
    const pipeline = pipelines.body.pipelines[0]
    const stage = pipeline.stages[0]

    const configured = await call(
      'PATCH',
      `/pipelines/${pipeline.id}/stages/${stage.id}`,
      { forecastCategory: 'best_case', probability: 90 },
    )
    expect(configured.status).toBe(200)
    expect(configured.body.stage).toMatchObject({
      forecastCategory: 'best_case',
      probability: 90,
    })

    const created = await call('POST', '/deals', { name: 'Native forecast deal', amountMinor: 100_000 })
    expect(created.status).toBe(201)

    const forecast = await call('GET', '/deal-forecast')
    expect(forecast.status).toBe(200)
    expect(forecast.body.version).toBe(2)
    expect(forecast.body.sources).toContainEqual(
      expect.objectContaining({ connectionId: 'aera_crm', origin: 'aera_crm' }),
    )
    const item = forecast.body.items.find((row: { recordId: string }) => row.recordId === created.body.record.id)
    expect(item).toMatchObject({
      origin: 'aera_crm',
      category: 'best_case',
      categorySource: 'crm_stage',
      probabilitySource: 'crm_stage',
      probability: 0.9,
      amountMinor: 100_000,
      expectedMinor: 90_000,
    })
    expect(item.factors).toContainEqual(
      expect.objectContaining({ code: 'crm_stage_probability', configuredPercent: 90 }),
    )
  })
})
