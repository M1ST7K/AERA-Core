import { MemoryCrmStore } from '@aera/db'
import { MVP_ENTITLEMENTS, salesMeta, type Workspace } from '@aera/domain'
import { MemoryTenantStore } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import {
  callItemKey,
  callTaskReply,
  createCallFollowupTask,
  loadCallLoss,
  loadCallsWithoutDeal,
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
