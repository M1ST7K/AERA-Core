import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

const auth = (access = token) => ({ authorization: `Bearer ${access}` })
const get = (path: string, access = token) =>
  ctx.app.request(`/v1${path}`, { headers: auth(access) })
const send = (path: string, method: string, body: unknown, access = token) =>
  ctx.app.request(`/v1${path}`, {
    method,
    headers: { ...auth(access), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

beforeAll(async () => {
  ctx = await bootstrapDemoApi()
  const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await res.json()) as AuthSessionDto).accessToken
})

type CacPlanResponse = {
  version: number
  currency: string
  thresholdPercent: number
  plans: Record<string, number>
  comparisons: Array<{
    channelKey: string
    targetMinor: number
    actualMinor: number | null
    status: 'ok' | 'exceeded' | 'unavailable'
  }>
}

describe('CAC channel plan API', () => {
  it('persists a sorted plan map and compares by deterministic channel key', async () => {
    const dimensions = (await (
      await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/dimensions`)
    ).json()) as { channels: string[] }
    const channel = dimensions.channels.find((value) => value.length > 0)
    expect(channel).toBeTruthy()
    const second = dimensions.channels.find((value) => value !== channel)
    const plans: Record<string, number> = second
      ? { [second]: 25_000, [channel!]: 15_000 }
      : { [channel!]: 15_000 }

    const saved = await send(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/cac-plan`, 'PUT', {
      plans,
    })
    expect(saved.status).toBe(200)
    const body = (await saved.json()) as CacPlanResponse
    expect(body.version).toBe(1)
    expect(body.currency).toBeTruthy()
    expect(body.thresholdPercent).toBeGreaterThan(0)
    expect(Object.keys(body.plans)).toEqual(Object.keys(plans).sort())
    expect(body.plans).toEqual(Object.fromEntries(Object.entries(plans).sort(([a], [b]) => a.localeCompare(b))))
    expect(body.comparisons.find((item) => item.channelKey === channel)).toMatchObject({
      channelKey: channel,
      targetMinor: 15_000,
    })

    const loaded = await get(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/cac-plan`)
    expect(loaded.status).toBe(200)
    expect(((await loaded.json()) as CacPlanResponse).plans).toEqual(body.plans)

    const invalid = await send(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/cac-plan`, 'PUT', {
      plans: { [channel!]: 0 },
    })
    expect(invalid.status).toBe(400)
    expect(((await invalid.json()) as { error: { code: string } }).error.code).toBe(
      'VALIDATION_FAILED',
    )

    const cleared = await send(`/workspaces/${DEMO_WORKSPACE_ID}/analytics/cac-plan`, 'PUT', {
      plans: {},
    })
    expect(cleared.status).toBe(200)
    expect(((await cleared.json()) as CacPlanResponse).plans).toEqual({})
  })

  it('allows analytics readers to read the plan but only workspace updaters to change it', async () => {
    const at = new Date().toISOString()
    await ctx.auth.store.ensureUser({
      id: 'usr_cac_plan_member',
      email: 'cac-plan-member@example.com',
      displayName: 'CAC plan member',
      createdAt: at,
      emailVerifiedAt: at,
    })
    const added = await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/members`, {
      method: 'POST',
      headers: { ...auth(), 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'cac-plan-member@example.com', role: 'member' }),
    })
    expect(added.status).toBe(201)
    const member = await ctx.auth.issueSession('usr_cac_plan_member', 'cac-plan-test')

    const readable = await get(
      `/workspaces/${DEMO_WORKSPACE_ID}/analytics/cac-plan`,
      member.accessToken,
    )
    expect(readable.status).toBe(200)

    const forbidden = await send(
      `/workspaces/${DEMO_WORKSPACE_ID}/analytics/cac-plan`,
      'PUT',
      { plans: {} },
      member.accessToken,
    )
    expect(forbidden.status).toBe(403)
    const error = (await forbidden.json()) as {
      error: { code: string; requiredPermission?: string }
    }
    expect(error.error.code).toBe('PERMISSION_DENIED')
    expect(error.error.requiredPermission).toBe('workspace.update')
  })
})
