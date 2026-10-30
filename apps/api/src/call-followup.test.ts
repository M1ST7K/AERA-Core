import type { AuthSessionDto } from '@aera/contracts'
import { MemoryCrmStore } from '@aera/db'
import { DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { callFollowupTelegramAlerts } from './call-followup'
import { composeCallsWithoutDealAlert } from './telegram-text'

let ctx: Awaited<ReturnType<typeof bootstrapDemoApi>>
let owner: string
let clock: Date
let seq = 0

const W = `/v1/workspaces/${DEMO_WORKSPACE_ID}`

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

async function call(method: string, path: string, body?: unknown, token = owner) {
  seq += 1
  const response = await ctx.app.request(`${W}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': `followup_key_${seq}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Json }
}

const logCall = (phone: string, hoursAgo: number, outcome = 'answered') =>
  call('POST', '/sales-operations', {
    action: 'log_call',
    origin: 'user',
    confirm: true,
    direction: 'inbound',
    outcome,
    durationSeconds: null,
    subjectType: 'contact',
    subjectId: 'ct_unknown',
    phone,
    occurredAt: new Date(clock.getTime() - hoursAgo * 3_600_000).toISOString(),
  })

beforeEach(async () => {
  clock = new Date('2026-10-30T12:00:00.000Z')
  ctx = await bootstrapDemoApi({ now: () => clock })
  const session = await ctx.app.request('/v1/auth/demo-session', { method: 'POST' })
  owner = ((await session.json()) as AuthSessionDto).accessToken
})

describe('calls without a deal', () => {
  it('stores a normalized number and lists numbers with no deal', async () => {
    const logged = await logCall('8 (912) 345-67-89', 30, 'missed')
    expect(logged.status).toBe(200)
    expect(logged.body.record.phoneKey).toBe('79123456789')
    await logCall('+7 912 345 67 89', 27)
    await logCall('+7 900 111 22 33', 2)

    const { status, body } = await call('GET', '/calls-without-deal')
    expect(status).toBe(200)
    expect(body.hours).toBe(24)
    expect(body.items).toEqual([
      expect.objectContaining({
        phoneKey: '79123456789',
        phone: '+79123456789',
        masked: '+7 912 ***-**-89',
        calls: 2,
        missed: 1,
        party: null,
      }),
    ])
  })

  it('does not report a number whose contact got a deal', async () => {
    await logCall('+7 912 345 67 89', 30)
    const contact = (
      await call('POST', '/crm/contacts', { firstName: 'Анна', phone: '89123456789' })
    ).body.record
    const deal = (await call('POST', '/crm/deals', { name: 'Заявка' })).body.record
    const link = await call('POST', '/crm/associations', {
      from: { type: 'deal', id: deal.id },
      to: { type: 'contact', id: contact.id },
    })
    expect(link.status).toBe(201)
    expect((await call('GET', '/calls-without-deal')).body.items).toEqual([])
  })

  it('follows the workspace hours and excluded numbers', async () => {
    await logCall('+7 912 345 67 89', 8)
    expect((await call('GET', '/calls-without-deal')).body.items).toEqual([])
    const patch = await call('PATCH', '', {
      callFollowupHours: 6,
      callFollowupExcludedPhones: ['8 (900) 111-22-33'],
    })
    expect(patch.status).toBe(200)
    expect(patch.body.workspace ?? patch.body).toMatchObject({
      callFollowupHours: 6,
      callFollowupExcludedPhones: ['79001112233'],
    })
    await logCall('+7 900 111 22 33', 8)
    const items = (await call('GET', '/calls-without-deal')).body.items
    expect(items.map((item: Json) => item.phoneKey)).toEqual(['79123456789'])
  })

  it('rejects hours out of range and bad numbers', async () => {
    expect((await call('PATCH', '', { callFollowupHours: 0 })).status).toBe(400)
    expect((await call('PATCH', '', { callFollowupHours: 169 })).status).toBe(400)
    expect((await call('PATCH', '', { callFollowupExcludedPhones: ['123'] })).status).toBe(400)
  })

  it('sends Telegram only masked numbers, once per number, in the alert', async () => {
    await logCall('+7 912 345 67 89', 30)
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    const workspace = await repo.getWorkspace()
    // No CRM contacts: the number is reported without a party.
    const alerts = callFollowupTelegramAlerts(new MemoryCrmStore(), () => clock)
    const [alert] = await alerts({ repo, workspace, role: 'owner', lang: 'ru' })
    expect(alert!.keys).toHaveLength(1)
    expect(alert!.keys[0]).toMatch(/^call:[0-9a-f]{16}$/)
    expect(alert!.keys[0]).not.toContain('9123456789')
    const text = alert!.compose(new Set(alert!.keys))
    expect(text).toContain('+7 912 ***-**-89')
    expect(text).not.toContain('3456789')
  })
})

describe('calls without a deal and record access', () => {
  it('names a CRM contact only to members who may read it', async () => {
    const at = clock.toISOString()
    await ctx.auth.store.ensureUser({
      id: 'user_own',
      email: 'user_own@aera.invalid',
      displayName: 'user_own',
      createdAt: at,
      emailVerifiedAt: at,
    })
    await ctx.runtime.store.addMembership({
      workspaceId: DEMO_WORKSPACE_ID,
      userId: 'user_own',
      role: 'member',
    })
    const memberToken = (await ctx.auth.issueSession('user_own', 'test')).accessToken
    await logCall('+7 912 345 67 89', 30)
    const contact = (
      await call('POST', '/crm/contacts', { firstName: 'Анна', phone: '89123456789' })
    ).body.record
    const own = { read: 'own', create: 'own', update: 'own', delete: 'none', export: 'none' }
    const set = await call('POST', '/access/permission-sets', {
      name: 'Только свои',
      grants: { contact: own, '*': own },
    })
    expect(set.status).toBe(201)
    const assigned = await call('PUT', '/access/assignments/user_own', {
      permissionSetId: set.body.permissionSet.permissionSetId,
    })
    expect(assigned.status).toBe(200)

    const ownerView = (await call('GET', '/calls-without-deal')).body.items
    expect(ownerView[0].party).toEqual({ type: 'contact', id: contact.id })
    const memberView = await call('GET', '/calls-without-deal', undefined, memberToken)
    expect(memberView.status).toBe(200)
    expect(memberView.body.items).toEqual([
      expect.objectContaining({ phoneKey: '79123456789', party: null }),
    ])
  })

  it('keeps reporting a number after the longest deadline has passed', async () => {
    expect((await call('PATCH', '', { callFollowupHours: 168 })).status).toBe(200)
    await logCall('+7 912 345 67 89', 170)
    const items = (await call('GET', '/calls-without-deal')).body.items
    expect(items.map((item: Json) => item.phoneKey)).toEqual(['79123456789'])
  })
})

describe('composeCallsWithoutDealAlert', () => {
  it('lists every fresh number, since each is remembered as delivered', () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      masked: `+7 900 ***-**-${String(i).padStart(2, '0')}`,
      calls: 1,
      missed: i % 2,
    }))
    const text = composeCallsWithoutDealAlert('<Ромашка>', items, 24)
    expect(text).toContain('&lt;Ромашка&gt;')
    expect(text.match(/•/g)).toHaveLength(12)
    expect(composeCallsWithoutDealAlert('A', items.slice(0, 1), 24, 'en')).toContain('within 24 h')
  })
})
