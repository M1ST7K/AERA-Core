import type {
  AuthSessionDto,
  CacBreakdownDto,
  SourceReconciliationDto,
  WorkspaceSummaryDto,
} from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const auth = () => ({ authorization: `Bearer ${token}` })
const get = (path: string) =>
  ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, { headers: auth() })
const patchWorkspace = (body: unknown) =>
  ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}`, {
    method: 'PATCH',
    headers: auth(),
    body: JSON.stringify(body),
  })

beforeAll(async () => {
  ctx = await bootstrapDemoApi()
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await res.json()) as AuthSessionDto).accessToken
})

describe('CAC and source reconciliation API', () => {
  it('returns the CAC breakdown with its formula version and an honest metric', async () => {
    const res = await get('/analytics/cac')
    expect(res.status).toBe(200)
    const dto = (await res.json()) as CacBreakdownDto
    expect(dto.formulaVersion).toBe(1)
    expect(dto.metric.key).toBe('cac')
    for (const row of dto.rows) {
      if (row.cac === null) expect(row.unavailableReason).toBeTruthy()
      else expect(row.acquired).toBeGreaterThan(0)
    }
  })

  it('reconciles a business period and validates the period offset', async () => {
    const res = await get('/reconciliation')
    expect(res.status).toBe(200)
    const dto = (await res.json()) as SourceReconciliationDto
    expect(dto.thresholdPercent).toBe(20)
    expect(Array.isArray(dto.comparisons)).toBe(true)
    expect((await get('/reconciliation?offset=13')).status).toBe(400)
    expect((await get('/reconciliation?offset=-1')).status).toBe(400)
    expect((await get('/reconciliation?offset=x')).status).toBe(400)
    expect((await get('/reconciliation?offset=0')).status).toBe(200)
  })

  it('stores a per-workspace threshold, rejects out-of-range values and resets to default', async () => {
    const set = await patchWorkspace({ reconciliationThresholdPercent: 35 })
    expect(set.status).toBe(200)
    expect(((await set.json()) as WorkspaceSummaryDto).reconciliationThresholdPercent).toBe(35)
    expect(
      ((await (await get('/reconciliation')).json()) as SourceReconciliationDto).thresholdPercent,
    ).toBe(35)

    for (const bad of [0, 101, 12.5, '20']) {
      const res = await patchWorkspace({ reconciliationThresholdPercent: bad })
      expect(res.status).toBe(400)
    }

    const reset = await patchWorkspace({ reconciliationThresholdPercent: null })
    expect(((await reset.json()) as WorkspaceSummaryDto).reconciliationThresholdPercent).toBeNull()
    expect(
      ((await (await get('/reconciliation')).json()) as SourceReconciliationDto).thresholdPercent,
    ).toBe(20)
  })
})
