import { MemoryCrmStore } from '@aera/db'
import {
  MVP_ENTITLEMENTS,
  salesMeta,
  type Connection,
  type CrmContact,
  type Workspace,
} from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import {
  callEvidence,
  callItemKey,
  callTaskReply,
  createCallFollowupTask,
  loadCallLoss,
  loadCallsWithoutDeal,
  scanCallsWithoutDeal,
} from './call-followup'
import { logMangoCall } from './mango-call-analysis'

const NOW = new Date('2026-11-05T12:00:00.000Z')
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString()
const WS = 'ws_calls'
const PHONE = '79123456789'

function workspace(): Workspace {
  return {
    id: WS,
    name: 'Calls',
    status: 'active',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru-RU',
    isDemo: false,
    entitlements: MVP_ENTITLEMENTS,
    expectedBusinessSources: 1,
  }
}

async function setup() {
  const store = new MemoryTenantStore()
  await store.createWorkspace(workspace())
  for (const [userId, role] of [
    ['user_rop', 'admin'],
    ['user_manager', 'member'],
  ] as const) {
    await store.addMembership({
      workspaceId: WS,
      userId,
      role,
      status: 'active',
      joinedAt: ago(1000),
    })
  }
  const repo = await store.forWorkspace(WS)
  await repo.runSales(async (writer) => {
    const at = ago(1000)
    await writer.insert({
      ...salesMeta(at, {
        id: 'telephony',
        status: 'active',
        ownerId: 'user_manager',
        searchText: 'MANGO',
      }),
      kind: 'telephony_config',
      displayName: 'MANGO',
      tokenHash: 'x'.repeat(64),
      channel: 'telephony',
      recordingAnalysis: null,
    })
  })
  const isActiveMember = async (userId: string) =>
    (await store.listMemberships(userId)).some(
      (item) => item.workspaceId === WS && item.status === 'active',
    )
  return { store, repo, crm: new MemoryCrmStore(), isActiveMember }
}

describe('MANGO call → call without CRM → task', () => {
  it('logs a finished MANGO call once and surfaces it after the deadline', async () => {
    const { repo, crm } = await setup()
    const call = {
      entryId: 'entry-1',
      direction: 'inbound' as const,
      outcome: 'missed' as const,
      externalNumber: '+7 (912) 345-67-89',
      occurredAt: ago(30),
      durationSeconds: null,
    }
    expect(await logMangoCall(repo, 'conn_mango', call, NOW)).toBe('logged')
    expect(await logMangoCall(repo, 'conn_mango', call, NOW)).toBe('duplicate')

    const items = await loadCallsWithoutDeal(repo, crm, NOW)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ phoneKey: PHONE, calls: 1, missed: 1, qualified: true })
  })

  it('has no potential loss without a paid history: unavailable, never 0', async () => {
    const { repo, crm } = await setup()
    await logMangoCall(
      repo,
      'conn_mango',
      {
        entryId: 'entry-2',
        direction: 'inbound',
        outcome: 'missed',
        externalNumber: PHONE,
        occurredAt: ago(30),
        durationSeconds: null,
      },
      NOW,
    )
    const loss = await loadCallLoss(repo, await loadCallsWithoutDeal(repo, crm, NOW), NOW)
    expect(loss.valueMinor).toBeNull()
    expect(loss.availability).toBe('unavailable')
    expect(loss.qualifiedEnquiries).toBe(1)
    expect(loss.currency).toBe('RUB')
  })

  it('creates one call-back task for the telephony owner; a repeat tap is a no-op', async () => {
    const { repo, crm, isActiveMember } = await setup()
    await logMangoCall(
      repo,
      'conn_mango',
      {
        entryId: 'entry-3',
        direction: 'inbound',
        outcome: 'answered',
        externalNumber: PHONE,
        occurredAt: ago(30),
        durationSeconds: 95,
      },
      NOW,
    )
    const input = {
      repo,
      crm,
      actorId: 'user_rop',
      role: 'admin' as const,
      key: callItemKey(PHONE),
      isActiveMember,
      lang: 'ru' as const,
      now: NOW,
    }
    const first = await createCallFollowupTask(input)
    expect(first).toMatchObject({ status: 'created', ownerId: 'user_manager' })
    const second = await createCallFollowupTask(input)
    expect(second).toMatchObject({ status: 'existing' })
    if (first.status !== 'created' || second.status !== 'existing') throw new Error('unexpected')
    expect(second.taskId).toBe(first.taskId)

    const tasks = await repo.work().read((engine) => engine.snapshot().tasks)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      title: 'Перезвонить: +7 912 345-67-89',
      type: 'call',
      ownerId: 'user_manager',
      createdBy: 'user_rop',
    })
    expect(callTaskReply(first, 'ru')).toBe('Задача создана')
  })

  it('a member without tasks.assign gets the task themselves; unknown keys are not found', async () => {
    const { repo, crm, isActiveMember } = await setup()
    await logMangoCall(
      repo,
      'conn_mango',
      {
        entryId: 'entry-4',
        direction: 'inbound',
        outcome: 'missed',
        externalNumber: PHONE,
        occurredAt: ago(30),
        durationSeconds: null,
      },
      NOW,
    )
    const base = {
      repo,
      crm,
      actorId: 'user_manager',
      role: 'member' as const,
      isActiveMember,
      lang: 'en' as const,
      now: NOW,
    }
    expect(await createCallFollowupTask({ ...base, key: callItemKey(PHONE) })).toMatchObject({
      status: 'created',
      ownerId: 'user_manager',
    })
    expect(
      await createCallFollowupTask({ ...base, key: callItemKey(PHONE), ownerId: 'user_rop' }),
    ).toEqual({ status: 'forbidden' })
    expect(await createCallFollowupTask({ ...base, key: '0000000000000000' })).toEqual({
      status: 'not_found',
    })
  })
})

describe('call without CRM: evidence and lookup footprint (#353)', () => {
  const crmConnection = (id: string, status: Connection['health']['status']) =>
    ({
      id,
      workspaceId: WS,
      kind: 'business_source',
      position: 1,
      providerKey: 'crm-x',
      providerVersion: '1',
      displayName: `CRM ${id}`,
      accountDescriptor: '',
      category: 'crm',
      capabilities: {},
      health: { status, errorCount: 0 },
      createdAt: ago(1000),
    }) as unknown as Connection

  it('names the MANGO call, the sources checked and why a source could not be used', async () => {
    const { repo, crm } = await setup()
    await logMangoCall(
      repo,
      'conn_mango',
      {
        entryId: 'MTox-entry-9',
        direction: 'inbound',
        outcome: 'missed',
        externalNumber: PHONE,
        occurredAt: ago(30),
        durationSeconds: null,
      },
      NOW,
    )
    // The caller is a known contact in AERA's CRM, but nobody opened a deal.
    await crm.insertRecord(
      {
        id: 'ct_1',
        workspaceId: WS,
        objectType: 'contact',
        ownerUserId: 'user_manager',
        properties: {},
        tagIds: [],
        version: 1,
        createdAt: ago(500),
        updatedAt: ago(500),
        createdBy: 'user_manager',
        updatedBy: null,
        deletedAt: null,
        firstName: 'Иван',
        lastName: null,
        email: null,
        phone: '8 912 345-67-89',
        jobTitle: null,
        primaryCompanyId: null,
      } as CrmContact,
      [],
    )
    // Connection creation goes through the entitlement-checked bundle; the lookup only lists them.
    const view = Object.create(repo) as typeof repo
    view.listConnections = async () => [
      crmConnection('conn_ok', 'healthy'),
      crmConnection('conn_auth', 'action_required'),
      crmConnection('conn_off', 'disconnected'),
    ]

    const scan = await scanCallsWithoutDeal(view, crm, NOW)
    expect(scan.items).toHaveLength(1)
    expect(scan.items[0]?.match).toBe('party_without_deal')
    expect(scan.lookup.aeraCrm).toEqual({ contacts: 1, companies: 0, complete: true })
    expect(
      scan.lookup.sources.map((source) => [source.connectionId, source.checked, source.issue]),
    ).toEqual([
      ['conn_auth', true, 'needs_permission'],
      ['conn_off', false, 'disconnected'],
      ['conn_ok', true, 'no_phone_data'],
    ])

    const evidence = await callEvidence(
      repo,
      scan.items[0]!.callIds.flatMap((id) => scan.calls.get(id) ?? []),
    )
    expect(evidence).toHaveLength(1)
    expect(evidence[0]).toMatchObject({
      outcome: 'missed',
      provider: { connectionId: 'conn_mango', providerCallId: 'MTox-entry-9' },
    })
    // The number never leaves as evidence; only ids.
    expect(JSON.stringify(evidence)).not.toContain('912')
  })

  it('says no_party when nobody in the CRM has the number', async () => {
    const { repo, crm } = await setup()
    await logMangoCall(
      repo,
      'conn_mango',
      {
        entryId: 'entry-x',
        direction: 'inbound',
        outcome: 'answered',
        externalNumber: PHONE,
        occurredAt: ago(30),
        durationSeconds: 60,
      },
      NOW,
    )
    const scan = await scanCallsWithoutDeal(repo, crm, NOW)
    expect(scan.items[0]?.match).toBe('no_party')
    expect(scan.lookup.sources).toEqual([])
  })
})
