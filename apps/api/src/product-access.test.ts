import type { BillingReader, EffectiveAccessSnapshot, SubscriptionAccessState } from '@aera/domain'
import { DEMO_CONNECTIONS, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import type { AuthSessionDto } from '@aera/contracts'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { HttpError } from './http'
import {
  assertProductAccess,
  productAccessRequirementForMethod,
  requireProductAccess,
  resolveWorkspaceProductAccess,
} from './product-access'

const NOW = new Date('2026-10-12T12:00:00.000Z')
const WORKSPACE_ID = 'ws_product_access'

function snapshot(mode: EffectiveAccessSnapshot['mode']): EffectiveAccessSnapshot {
  return {
    mode,
    reason: mode === 'FULL' ? 'PAID_PERIOD_ACTIVE' : 'POLICY_UNRESOLVED',
    source: 'PAID_SUBSCRIPTION',
    effectiveUntil: mode === 'FULL' ? '2026-11-01T00:00:00.000Z' : null,
    subscriptionStatus: mode === 'FULL' ? 'ACTIVE' : 'PAST_DUE',
  }
}

function billing(state?: SubscriptionAccessState): BillingReader {
  return {
    getSubscriptionAccess: async (workspaceId) =>
      workspaceId === WORKSPACE_ID ? state : undefined,
  }
}

describe('product access guard', () => {
  it('maps safe HTTP methods to reads and mutations to writes', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get'])
      expect(productAccessRequirementForMethod(method), method).toBe('read')
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
      expect(productAccessRequirementForMethod(method), method).toBe('write')
  })

  it('allows FULL for product reads and writes', () => {
    expect(() => assertProductAccess(snapshot('FULL'), 'read')).not.toThrow()
    expect(() => assertProductAccess(snapshot('FULL'), 'write')).not.toThrow()
  })

  it('keeps reserved READ_ONLY/BLOCKED protocol behavior explicit', () => {
    const readOnly = snapshot('READ_ONLY')
    expect(() => assertProductAccess(readOnly, 'read')).not.toThrow()
    expect(() => assertProductAccess(readOnly, 'write')).toThrow(HttpError)

    try {
      assertProductAccess(snapshot('BLOCKED'), 'read')
      throw new Error('expected blocked product read to be rejected')
    } catch (error) {
      expect(error).toBeInstanceOf(HttpError)
      expect(error).toMatchObject({ status: 403, code: 'PRODUCT_ACCESS_BLOCKED' })
    }
  })

  it('resolves an active paid period with paid authority', async () => {
    const state: SubscriptionAccessState = {
      workspaceId: WORKSPACE_ID,
      status: 'ACTIVE',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    }

    await expect(
      requireProductAccess(WORKSPACE_ID, 'read', {
        billing: billing(state),
        now: () => NOW,
      }),
    ).resolves.toEqual({
      mode: 'FULL',
      reason: 'PAID_PERIOD_ACTIVE',
      source: 'PAID_SUBSCRIPTION',
      effectiveUntil: '2026-11-01T00:00:00.000Z',
      subscriptionStatus: 'ACTIVE',
    })
  })

  it('uses the no-card free baseline when paid authority is absent', async () => {
    await expect(
      resolveWorkspaceProductAccess(WORKSPACE_ID, {
        billing: billing(),
        now: () => NOW,
      }),
    ).resolves.toEqual({
      mode: 'FULL',
      reason: 'FREE_ACCESS',
      source: 'FREE_ACCESS',
      effectiveUntil: null,
      subscriptionStatus: null,
    })
  })

  it('keeps PAST_DUE reads and blocks writes as READ_ONLY recovery', async () => {
    const state: SubscriptionAccessState = {
      workspaceId: WORKSPACE_ID,
      status: 'PAST_DUE',
      currentPeriodEnd: '2026-11-01T00:00:00.000Z',
    }

    await expect(
      requireProductAccess(WORKSPACE_ID, 'read', {
        billing: billing(state),
        now: () => NOW,
      }),
    ).resolves.toMatchObject({
      mode: 'READ_ONLY',
      reason: 'PAID_PAST_DUE',
      source: 'PAID_SUBSCRIPTION',
      subscriptionStatus: 'PAST_DUE',
    })
    await expect(
      requireProductAccess(WORKSPACE_ID, 'write', {
        billing: billing(state),
        now: () => NOW,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'PRODUCT_ACCESS_READ_ONLY' })
  })

  it('fails closed when billing authority is not composed', async () => {
    await expect(
      resolveWorkspaceProductAccess(WORKSPACE_ID, { now: () => NOW }),
    ).rejects.toMatchObject({ status: 503, code: 'ENTITLEMENTS_UNAVAILABLE' })
  })
})

const FREE_NOW = new Date('2026-10-20T12:00:00.000Z')
let paid = false
const demoBilling: BillingReader & { getSubscriptionOverview: () => Promise<null> } = {
  getSubscriptionAccess: async (workspaceId) =>
    paid
      ? { workspaceId, status: 'ACTIVE', currentPeriodEnd: '2026-11-20T00:00:00.000Z' }
      : undefined,
  getSubscriptionOverview: async () => null,
}

let api: Awaited<ReturnType<typeof bootstrapDemoApi>>
let auth: string
const get = (path: string, init: RequestInit = {}) =>
  api.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}${path}`, {
    ...init,
    headers: { authorization: auth, ...(init.headers ?? {}) },
  })

describe('no-card free product access', () => {
  beforeEach(async () => {
    paid = false
    api = await bootstrapDemoApi({
      now: () => FREE_NOW,
      billingReader: demoBilling,
    })
    const session = (await (
      await api.app.request('/v1/auth/demo-session', { method: 'POST' })
    ).json()) as AuthSessionDto
    auth = `Bearer ${session.accessToken}`
  })

  it('keeps the core product loop readable and writable without payment or a trial clock', async () => {
    for (const path of ['/dashboard', '/revenue', '/insights', '/data-quality', '/connections']) {
      expect((await get(path)).status, path).toBe(200)
    }
    expect(
      (await get(`/connections/${DEMO_CONNECTIONS.crm}/sync`, { method: 'POST' })).status,
    ).not.toBe(403)
  })

  it('keeps account, billing and entitlements available in free mode', async () => {
    expect((await get('/billing/subscription')).status).toBe(200)
    expect((await get('/entitlements')).status).toBe(200)
    expect((await get('/members')).status).toBe(200)
  })

  it('requires an authenticated member before revealing workspace product data', async () => {
    const anonymous = await api.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/dashboard`)
    expect(anonymous.status).toBe(401)
  })

  it('continues to work after a paid subscription becomes active', async () => {
    expect((await get('/dashboard')).status).toBe(200)
    paid = true
    expect((await get('/dashboard')).status).toBe(200)
  })

  it('does not use commercial state to admit unauthenticated webhook data', async () => {
    const response = await api.app.request(
      `/v1/webhooks/${DEMO_WORKSPACE_ID}/${DEMO_CONNECTIONS.crm}`,
      { method: 'POST', body: '{}' },
    )
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ error: { code: 'WEBHOOK_SIGNATURE_INVALID' } })
  })
})
