import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import {
  parseSuppressionInput,
  ruleMatches,
  signalTypeOfKey,
  suppressionMatcher,
  type SignalSuppression,
} from './signal-suppression'

const at = new Date('2026-11-13T09:00:00Z')
const entry = (patch: Partial<SignalSuppression>): SignalSuppression => ({
  id: 'sup_1',
  kind: 'event',
  eventKey: null,
  match: null,
  reason: 'closed',
  note: null,
  expiresAt: null,
  createdBy: 'u',
  createdAt: at.toISOString(),
  ...patch,
})

describe('signal suppression rules', () => {
  it('classifies alert keys by signal type', () => {
    expect(signalTypeOfKey('stale:r1:s1')).toBe('stale_deal')
    expect(signalTypeOfKey('call:abc')).toBe('call_without_deal')
    expect(signalTypeOfKey('issue:1')).toBe('data_problem')
    expect(signalTypeOfKey('signal:CAC:2026-11')).toBe('business_signal')
  })

  it('remembers a closed event for good and honors expiry', () => {
    const m = suppressionMatcher(
      [
        entry({ eventKey: 'stale:r1:s1' }),
        entry({ id: 'old', eventKey: 'call:x', expiresAt: '2026-11-12T00:00:00Z' }),
      ],
      at,
    )
    expect(m.isKeySuppressed('stale:r1:s1')).toBe(true)
    expect(m.isKeySuppressed('stale:r1:s2')).toBe(false)
    expect(m.isKeySuppressed('call:x')).toBe(false)
  })

  it('matches criteria and never treats an unknown amount as below the limit', () => {
    const rule = { signal: 'stale_deal' as const, belowAmountMinor: 100_000 }
    expect(ruleMatches(rule, { key: 'stale:a:b', amountMinor: 50_000 })).toBe(true)
    expect(ruleMatches(rule, { key: 'stale:a:b', amountMinor: 150_000 })).toBe(false)
    expect(ruleMatches(rule, { key: 'stale:a:b', amountMinor: null })).toBe(false)
    expect(ruleMatches({ stageId: 's9' }, { key: 'stale:a:s9', stageId: 's9' })).toBe(true)
    expect(ruleMatches({ stageId: 's9' }, { key: 'stale:a:s9' })).toBe(false)
  })

  it('rejects a rule without criteria and a past expiry', () => {
    expect(() => parseSuppressionInput({ kind: 'rule', match: {} }, at)).toThrow()
    expect(() =>
      parseSuppressionInput({ kind: 'event', eventKey: 'stale:a', expiresAt: '2020-01-01' }, at),
    ).toThrow()
    expect(parseSuppressionInput({ kind: 'event', eventKey: 'stale:a:b' }, at)).toMatchObject({
      kind: 'event',
      eventKey: 'stale:a:b',
      reason: 'excluded',
    })
  })
})

describe('signal suppression API', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let owner: string
  const base = `/v1/workspaces/${DEMO_WORKSPACE_ID}/signal-suppressions`
  const call = (method: string, path: string, body?: unknown) =>
    ctx.app.request(path, {
      method,
      headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  beforeAll(async () => {
    ctx = await bootstrapDemoApi()
    const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await res.json()) as AuthSessionDto).accessToken
  })

  it('adds an event once, lists it, writes an audit entry and removes it', async () => {
    const first = await call('POST', base, {
      kind: 'event',
      eventKey: 'stale:r1:s1',
      reason: 'closed',
    })
    expect(first.status).toBe(201)
    const id = ((await first.json()) as { suppression: { id: string } }).suppression.id
    const again = await call('POST', base, { kind: 'event', eventKey: 'stale:r1:s1' })
    expect(((await again.json()) as { suppression: { id: string } }).suppression.id).toBe(id)
    const rule = await call('POST', base, { kind: 'rule', match: { signal: 'call_without_deal' } })
    expect(rule.status).toBe(201)
    const list = (await (await call('GET', base)).json()) as {
      suppressions: { id: string; active: boolean }[]
    }
    expect(list.suppressions).toHaveLength(2)
    expect(list.suppressions.every((s) => s.active)).toBe(true)
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    expect((await repo.listAudit()).some((a) => a.action === 'signal_suppression_changed')).toBe(
      true,
    )
    expect((await call('DELETE', `${base}/${id}`)).status).toBe(204)
    expect((await call('DELETE', `${base}/${id}`)).status).toBe(404)
  })
})
