import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AccessTeam, RecordPermissionSet } from '@aera/domain'
import {
  DrizzleAccessPolicyStore,
  MemoryAccessPolicyStore,
  type AccessPolicyStore,
} from './access-store'
import { createPgliteDb } from './index'
import * as a from './access-schema'
import * as s from './schema'

const at = '2026-10-22T20:00:00.000Z'
const all = { read: 'all', create: 'all', update: 'all', delete: 'all', export: 'all' } as const

const team = (
  id: string,
  workspaceId: string,
  name: string,
  memberUserIds: string[],
): AccessTeam => ({
  id,
  workspaceId,
  name,
  memberUserIds,
  createdAt: at,
  updatedAt: at,
})
const set = (id: string, workspaceId: string, name: string): RecordPermissionSet => ({
  id,
  workspaceId,
  name,
  description: '',
  grants: { '*': all },
  createdAt: at,
  updatedAt: at,
})

let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
})

let pgDb: Awaited<ReturnType<typeof createPgliteDb>>['db'] | undefined

async function stores(): Promise<Array<[string, AccessPolicyStore]>> {
  const pg = await createPgliteDb()
  pgDb = pg.db
  close = pg.close
  for (const id of ['ws_a', 'ws_b'])
    await pg.db.insert(s.workspaces).values({
      id,
      name: id,
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru',
      isDemo: false,
    })
  return [
    ['memory', new MemoryAccessPolicyStore()],
    ['postgres', new DrizzleAccessPolicyStore(pg.db as never)],
  ]
}

describe('access policy store parity', () => {
  let both: Array<[string, AccessPolicyStore]>
  beforeEach(async () => {
    both = await stores()
  })

  it('keeps teams, sets and assignments per workspace with the same answers in both stores', async () => {
    for (const [, store] of both) {
      const a = store.forWorkspace('ws_a')
      const b = store.forWorkspace('ws_b')
      expect(await a.saveTeam(team('team_1', 'ws_a', 'Продажи', ['u2', 'u1']))).toBe('ok')
      expect(await a.saveTeam(team('team_2', 'ws_a', ' продажи ', []))).toBe('name_taken')
      expect(await b.saveTeam(team('team_3', 'ws_b', 'Продажи', []))).toBe('ok')
      expect((await a.listTeams()).map((t) => [t.id, t.memberUserIds])).toEqual([
        ['team_1', ['u1', 'u2']],
      ])
      expect(await b.deleteTeam('team_1')).toBe('missing')

      expect(await a.saveRecordPermissionSet(set('pset_1', 'ws_a', 'Менеджер'))).toBe('ok')
      expect(
        await b.setAssignment('u1', {
          permissionSetId: 'pset_1',
          assignedBy: 'u0',
          assignedAt: at,
        }),
      ).toBe('missing_set')
      expect(
        await a.setAssignment('u1', {
          permissionSetId: 'pset_1',
          assignedBy: 'u0',
          assignedAt: at,
        }),
      ).toBe('ok')
      expect(await a.deleteRecordPermissionSet('pset_1')).toBe('in_use')
      expect(await b.listAssignments()).toEqual([])

      await a.forgetUser('u1')
      expect(await a.listAssignments()).toEqual([])
      expect((await a.listTeams())[0]?.memberUserIds).toEqual(['u2'])
      expect(await a.deleteRecordPermissionSet('pset_1')).toBe('ok')
      expect(await a.deleteTeam('team_1')).toBe('ok')
      expect(await a.listTeams()).toEqual([])
    }
  })

  it('refuses at the schema level a member row or assignment pointing into another workspace', async () => {
    const store = both.find(([name]) => name === 'postgres')![1]
    expect(await store.forWorkspace('ws_b').saveTeam(team('team_b', 'ws_b', 'B', []))).toBe('ok')
    expect(
      await store.forWorkspace('ws_b').saveRecordPermissionSet(set('pset_b', 'ws_b', 'B')),
    ).toBe('ok')
    await expect(
      pgDb!
        .insert(a.accessTeamMembers)
        .values({ workspaceId: 'ws_a', teamId: 'team_b', userId: 'u1' }),
    ).rejects.toThrow()
    await expect(
      pgDb!.insert(a.accessAssignments).values({
        workspaceId: 'ws_a',
        userId: 'u1',
        permissionSetId: 'pset_b',
        assignedBy: 'u0',
        assignedAt: at,
      }),
    ).rejects.toThrow()
  })
})
