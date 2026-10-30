import { presetById } from '@aera/connector-presets'
import type { AuthSessionDto } from '@aera/contracts'
import { MemoryCrmStore, MemoryMaxStore } from '@aera/db'
import { acceptedDelivery, type CanonicalRecord } from '@aera/domain'
import { DEMO_USER_ID, DEMO_WORKSPACE_ID } from '@aera/integration-runtime/demo'
import { beforeEach, describe, expect, it } from 'vitest'
import { bootstrapDemoApi } from './bootstrap'
import { callFollowupTelegramAlerts } from './call-followup'
import { runMaxCallFollowupSweep } from './max-call-followup'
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

function syncedRecord(
  input: Pick<CanonicalRecord, 'id' | 'canonicalType' | 'source' | 'occurredAt'> &
    Partial<Pick<CanonicalRecord, 'relations' | 'crossReferences'>>,
): CanonicalRecord {
  return {
    id: input.id,
    workspaceId: DEMO_WORKSPACE_ID,
    connectionId: 'conn_bitrix24',
    canonicalType: input.canonicalType,
    source: input.source,
    mappingVersion: 1,
    attributes: {},
    relations: input.relations ?? {},
    identifiers: [],
    crossReferences: input.crossReferences ?? [],
    presentFields: [],
    occurredAt: input.occurredAt,
    updatedAt: input.occurredAt,
    deleted: false,
    provenance: { provider: 'bitrix24', connectorVersion: 'test' },
  }
}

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

  it('matches synced CRM contacts/deals and leads by provider-local phone evidence', async () => {
    await logCall('+7 912 345 67 89', 30)
    await logCall('+7 900 111 22 33', 30)
    const repo = await ctx.runtime.store.forWorkspace(DEMO_WORKSPACE_ID)
    await repo.saveRecord(
      syncedRecord({
        id: 'bx_contact_1',
        canonicalType: 'customer',
        source: { providerEntityType: 'contacts', providerEntityId: '1' },
        occurredAt: new Date(clock.getTime() - 40 * 3_600_000).toISOString(),
        crossReferences: [{ field: 'contact_phone', value: '+7 (912) 345-67-89' }],
      }),
    )
    await repo.saveRecord(
      syncedRecord({
        id: 'bx_deal_1',
        canonicalType: 'opportunity',
        source: { providerEntityType: 'deals', providerEntityId: '10' },
        occurredAt: new Date(clock.getTime() - 20 * 3_600_000).toISOString(),
        relations: { customer: { providerEntityType: 'contacts', providerEntityId: '1' } },
      }),
    )
    await repo.saveRecord(
      syncedRecord({
        id: 'bx_lead_2',
        canonicalType: 'lead',
        source: { providerEntityType: 'leads', providerEntityId: '2' },
        occurredAt: new Date(clock.getTime() - 18 * 3_600_000).toISOString(),
        crossReferences: [{ field: 'contact_phone', value: '8 900 111-22-33' }],
      }),
    )
    expect((await call('GET', '/calls-without-deal')).body.items).toEqual([])
  })

  it('Bitrix24 preset requests PHONE and maps it only to local cross references', () => {
    const preset = presetById('bitrix24')
    expect(preset?.method).toBe('api')
    if (!preset || preset.method !== 'api') throw new Error('Bitrix24 API preset missing')
    const config = preset.build({ portal: 'example.bitrix24.ru', webhook: '1/test' })
    const contacts = config.resources.find((resource) => resource['key'] === 'contacts')
    expect(contacts?.['query']).toMatchObject({ 'select[2]': 'PHONE' })
    expect(config.fieldMaps['contacts']?.crossReferences).toContainEqual({
      field: 'contact_phone',
      path: 'PHONE.0.VALUE',
    })
    expect(config.fieldMaps['leads']?.crossReferences).toContainEqual({
      field: 'contact_phone',
      path: 'PHONE.0.VALUE',
    })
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
    const alerts = callFollowupTelegramAlerts(new MemoryCrmStore(), () => clock)
    const [alert] = await alerts({ repo, workspace, role: 'owner', lang: 'ru' })
    expect(alert!.keys).toHaveLength(1)
    expect(alert!.keys[0]).toMatch(/^call:[0-9a-f]{16}$/)
    expect(alert!.keys[0]).not.toContain('9123456789')
    const text = alert!.compose(new Set(alert!.keys))
    expect(text).toContain('+7 912 ***-**-89')
    expect(text).not.toContain('3456789')
  })

  it('sends the same critical signal through MAX, masked and deduplicated', async () => {
    await logCall('+7 912 345 67 89', 30)
    const store = new MemoryMaxStore()
    await store.linkAccount({
      maxUserId: '10001',
      workspaceId: DEMO_WORKSPACE_ID,
      userId: DEMO_USER_ID,
      chatId: '20001',
      username: null,
      firstName: 'Owner',
      lastName: null,
      language: 'ru',
      notificationsEnabled: true,
      digestEnabled: true,
      criticalAlertsEnabled: true,
      lastAlertFingerprint: null,
      lastDigestDate: null,
      linkedAt: clock.toISOString(),
      lastSeenAt: clock.toISOString(),
      stoppedAt: null,
    })
    const sent: string[] = []
    const options = {
      tenantStore: ctx.runtime.store,
      maxStore: store,
      crm: new MemoryCrmStore(),
      client: {
        sendText: async (_chatId: string, text: string) => {
          sent.push(text)
          return acceptedDelivery(`max_${sent.length}`)
        },
      },
      now: () => clock,
    }
    await runMaxCallFollowupSweep(options)
    await runMaxCallFollowupSweep(options)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('+7 912 ***-**-89')
    expect(sent[0]).not.toContain('3456789')
    expect((await store.getAccount('10001'))?.lastAlertFingerprint).toMatch(
      /^call:[0-9a-f]{16}$/,
    )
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