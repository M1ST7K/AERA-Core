import type { AuthSessionDto } from '@aera/contracts'
import type {
  PaymentCheckDecisionDto,
  PaymentCheckDto,
  RevenueControlProjectionDto,
} from '@aera/contracts/revenue-control'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let token: string

beforeEach(async () => {
  ctx = await bootstrapDemoApi()
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  token = ((await session.json()) as AuthSessionDto).accessToken
})

const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}`
const call = (path: string, init: RequestInit = {}, access: string | null = token) =>
  ctx.app.request(`${base}${path}`, {
    ...init,
    headers: {
      ...(access ? { authorization: `Bearer ${access}` } : {}),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
    },
  })
const check = async () => (await (await call('/payment-check')).json()) as PaymentCheckDto
const decide = (paymentId: string, body: Record<string, string>) =>
  call(`/payment-check/${encodeURIComponent(paymentId)}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  })

describe('payment check', () => {
  it('asks only about payments AERA could not settle, oldest first, with money kept in minor units', async () => {
    const body = await check()
    expect(body.currency).toBeTruthy()
    expect(body.open.length).toBeGreaterThan(0)
    const times = body.open.map((item) => item.occurredAt)
    expect([...times].sort()).toEqual(times)
    for (const item of body.open) {
      expect(['partial', 'unmatched', 'ambiguous']).toContain(item.status)
      expect(item.candidates.length).toBeLessThanOrEqual(20)
      if (item.suggestion)
        expect(item.candidates.map((c) => c.outcomeId)).not.toContain(item.suggestion.outcomeId)
    }
    expect(body.checked).toBe(0)
    expect(body.decisions).toEqual([])
  })

  it('links a payment, shows it as answered, and undo brings the question back', async () => {
    const before = await check()
    const item = before.open.find((candidate) => candidate.candidates.length > 0)!
    const target = item.candidates[0]!.outcomeId
    const saved = await decide(item.paymentId, { kind: 'linked', outcomeId: target })
    expect(saved.status).toBe(200)
    expect(((await saved.json()) as PaymentCheckDecisionDto).outcomeId).toBe(target)

    const after = await check()
    expect(after.open.map((open) => open.paymentId)).not.toContain(item.paymentId)
    expect(after.checked).toBe(1)
    expect(after.decisions[0]).toMatchObject({ paymentId: item.paymentId, kind: 'linked' })
    const control = (await (await call('/revenue-control')).json()) as RevenueControlProjectionDto
    expect(
      control.reconciliation.items.find((row) => row.paymentId === item.paymentId),
    ).toMatchObject({ outcomeId: target, decision: 'linked' })

    expect((await call(`/payment-check/${item.paymentId}`, { method: 'DELETE' })).status).toBe(200)
    expect((await check()).open.map((open) => open.paymentId)).toContain(item.paymentId)
    expect((await call(`/payment-check/${item.paymentId}`, { method: 'DELETE' })).status).toBe(404)
  })

  it('"not from a customer" removes the payment from paid revenue', async () => {
    const before = await check()
    const item = before.open.find(
      (candidate) => !candidate.refund && (candidate.amountMinor ?? 0) > 0,
    )!
    const paid = async () =>
      ((await (await call('/revenue-control')).json()) as RevenueControlProjectionDto)
        .reconciliation
    const was = await paid()
    expect((await decide(item.paymentId, { kind: 'not_customer' })).status).toBe(200)
    const now = await paid()
    expect(now.excluded).toBe(was.excluded + 1)
    expect(now.items.map((row) => row.paymentId)).not.toContain(item.paymentId)
  })

  it('rejects bad answers, unknown payments and anonymous calls', async () => {
    const { open } = await check()
    const id = open[0]!.paymentId
    expect((await decide(id, { kind: 'maybe' })).status).toBe(400)
    expect((await decide(id, { kind: 'linked' })).status).toBe(400)
    expect((await decide(id, { kind: 'not_customer', outcomeId: 'x' })).status).toBe(400)
    expect((await decide(id, { kind: 'linked', outcomeId: 'oc_missing' })).status).toBe(404)
    expect((await decide('missing', { kind: 'not_customer' })).status).toBe(404)
    const linked = open.find((candidate) => candidate.candidates.length > 0)!
    await decide(linked.paymentId, { kind: 'linked', outcomeId: linked.candidates[0]!.outcomeId })
    // A manual link is not an automatic match; confirming it would silently drop the link.
    expect((await decide(linked.paymentId, { kind: 'confirmed' })).status).toBe(400)
    expect((await call('/payment-check', {}, null)).status).toBe(401)
  })
})
