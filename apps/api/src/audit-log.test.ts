import type { AuthSessionDto } from '@aera/contracts'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeAll, describe, expect, it } from 'vitest'
import { auditActorKind, auditCategory, safeAuditDetails } from './audit-log'
import { bootstrapDemoApi } from './bootstrap'

describe('audit journal classification', () => {
  it('splits security events from data changes', () => {
    expect(auditCategory('login')).toBe('security')
    expect(auditCategory('credential_changed')).toBe('security')
    expect(auditCategory('mapping_changed')).toBe('data')
    expect(auditCategory('crm_action_executed')).toBe('data')
  })

  it('tells a person from Ask AERA, automation and integrations', () => {
    const e = (actorId: string, action = 'mapping_changed', details = {}) =>
      auditActorKind({ actorId, action: action as never, details })
    expect(e('usr_1')).toBe('human')
    expect(e('usr_1', 'crm_action_previewed', { origin: 'ask_aera' })).toBe('ask_aera')
    expect(e('usr_1', 'ask_aera_voice_stt_requested')).toBe('ask_aera')
    expect(e('system')).toBe('automation')
    expect(e('integration:mango-office')).toBe('automation')
    expect(e('api-key:k1')).toBe('integration')
    expect(e('mcp-oauth:c1')).toBe('integration')
  })

  it('never returns secret-looking detail fields', () => {
    expect(safeAuditDetails({ accessToken: 'x', provider: 'amocrm', clientSecret: 'y' })).toEqual({
      provider: 'amocrm',
    })
  })
})

describe('audit journal API', () => {
  let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
  let owner: string
  beforeAll(async () => {
    ctx = await bootstrapDemoApi()
    const res = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
    owner = ((await res.json()) as AuthSessionDto).accessToken
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const at = '2026-11-13T06:00:00.000Z'
    await repo.appendAudit({
      id: 'a_sec',
      actorId: 'usr_x',
      action: 'role_changed',
      targetType: 'user',
      targetId: 'u',
      at,
      details: {},
    })
    await repo.appendAudit({
      id: 'a_ai',
      actorId: 'usr_x',
      action: 'crm_action_previewed',
      targetType: 'crm_action',
      targetId: 'p',
      at,
      details: { origin: 'ask_aera' },
    })
    await repo.appendAudit({
      id: 'a_sys',
      actorId: 'system',
      action: 'stale_deal_alert_delivered',
      targetType: 'user',
      targetId: 'u',
      at,
      details: { channel: 'telegram' },
    })
  })
  const get = async (q: string) =>
    (await (
      await ctx.app.request(`/v1/workspaces/${DEMO_WORKSPACE_ID}/audit-log${q}`, {
        headers: { authorization: `Bearer ${owner}` },
      })
    ).json()) as {
      items: { id: string; category: string; actorKind: string; actorId: string | null }[]
      counts: Record<string, number>
    }

  it('filters by category and by who acted', async () => {
    const security = await get('?category=security')
    expect(security.items.some((i) => i.id === 'a_sec')).toBe(true)
    expect(security.items.every((i) => i.category === 'security')).toBe(true)
    const ai = await get('?actor=ask_aera')
    expect(ai.items.map((i) => i.id)).toContain('a_ai')
    expect(ai.items.every((i) => i.actorKind === 'ask_aera' && i.actorId === null)).toBe(true)
    const auto = await get('?actor=automation&category=data')
    expect(auto.items.map((i) => i.id)).toContain('a_sys')
    expect(security.counts.security).toBeGreaterThan(0)
  })
})
