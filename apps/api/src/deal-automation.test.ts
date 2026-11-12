import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const headers = () => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
  'idempotency-key': `idem_${Math.random().toString(36).slice(2, 12)}`,
})

/** The few response fields these tests read. */
type Body = {
  id: string
  version: number
  stageId: string | null
  ownerId: string | null
  tags: string[]
  items: unknown[]
}

async function call(method: string, path: string, body?: unknown) {
  const response = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, {
    method,
    headers: headers(),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: (await response.json().catch(() => null)) as Body }
}

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
  expect((await call('PUT', '/automation/settings', { automationEnabled: true })).status).toBe(200)
})

async function pipeline() {
  const created = await call('POST', '/records/pipelines', {
    name: 'Sales',
    stages: [
      { name: 'New', position: 0 },
      { name: 'Proposal', position: 1 },
      { name: 'Won', position: 2, kind: 'won' },
    ],
  })
  return created.body as unknown as { id: string; stages: Array<{ id: string }> }
}

async function workflow(trigger: Record<string, unknown>, actions: unknown[]) {
  const saved = await call('POST', '/automation/workflows', {
    name: 'Deal flow',
    enabled: true,
    definition: { version: 1, trigger, conditions: [], branches: [], elseActions: actions },
  })
  expect(saved.status).toBeLessThan(300)
}

async function dealTasks(dealId: string) {
  const listed = await call('GET', `/tasks?entityType=deal&entityId=${dealId}&limit=50`)
  return (listed.body.items as Array<{ title: string; ownerId: string | null }>) ?? []
}

describe('deal workflows', () => {
  it('runs on a new deal and on entering a chosen stage, with tasks on the deal', async () => {
    const pipe = await pipeline()
    const [fresh, proposal, won] = pipe.stages
    await workflow({ type: 'record_created' }, [
      { id: 'a1', type: 'create_task', title: 'Call the client' },
    ])
    await workflow({ type: 'stage_changed', stageId: proposal?.id }, [
      { id: 'b1', type: 'create_task', title: 'Send the proposal' },
      { id: 'b2', type: 'edit_tags', record: 'deal', tag: 'proposal' },
    ])
    const deal = await call('POST', '/records/deals', {
      name: 'Automated',
      pipelineId: pipe.id,
      stageId: fresh?.id,
      ownerId: 'user_demo_owner',
    })
    expect(deal.status).toBe(201)
    expect((await dealTasks(deal.body.id)).map((task) => task.title)).toEqual(['Call the client'])
    expect((await dealTasks(deal.body.id))[0]?.ownerId).toBe('user_demo_owner')

    const moved = await call('PATCH', `/records/deals/${deal.body.id}`, {
      version: deal.body.version,
      stageId: proposal?.id,
    })
    expect(moved.status).toBe(200)
    const titles = (await dealTasks(deal.body.id)).map((task) => task.title).sort()
    expect(titles).toEqual(['Call the client', 'Send the proposal'])
    const after = await call('GET', `/records/deals/${deal.body.id}`)
    expect(after.body.tags).toEqual(['proposal'])

    // Another stage does not match; a rename is not a stage change.
    const renamed = await call('PATCH', `/records/deals/${deal.body.id}`, {
      version: after.body.version,
      name: 'Automated 2',
    })
    await call('PATCH', `/records/deals/${deal.body.id}`, {
      version: renamed.body.version,
      stageId: won?.id,
    })
    expect(await dealTasks(deal.body.id)).toHaveLength(2)
  })

  it('moves a deal and hands deals out in turn, without workflows feeding each other', async () => {
    const pipe = await pipeline()
    const [fresh, proposal] = pipe.stages
    await workflow({ type: 'record_created' }, [
      { id: 'c1', type: 'change_deal_stage', stage: proposal?.id },
      { id: 'c2', type: 'assign_round_robin', memberIds: ['user_demo_owner', 'user_missing'] },
    ])
    // Would loop if a workflow's own move started workflows again.
    await workflow({ type: 'stage_changed' }, [{ id: 'd1', type: 'create_task', title: 'Moved' }])
    const first = await call('POST', '/records/deals', {
      name: 'First',
      pipelineId: pipe.id,
      stageId: fresh?.id,
    })
    const read = await call('GET', `/records/deals/${first.body.id}`)
    expect(read.body.stageId).toBe(proposal?.id)
    expect(read.body.ownerId).toBe('user_demo_owner')
    expect(await dealTasks(first.body.id)).toHaveLength(0)
    // The second member is not active, so the turn fails honestly and the owner stays empty.
    const second = await call('POST', '/records/deals', {
      name: 'Second',
      pipelineId: pipe.id,
      stageId: fresh?.id,
    })
    const runs = await call('GET', '/automation/runs?limit=10')
    const failed = (runs.body.items as Array<{ status: string; failureReason: string | null }>)
      .filter((run) => run.status === 'failed')
      .map((run) => run.failureReason)
    expect(failed).toEqual(['DEAL_CHANGE_REFUSED'])
    expect((await call('GET', `/records/deals/${second.body.id}`)).body.ownerId).toBeNull()
  })
})
