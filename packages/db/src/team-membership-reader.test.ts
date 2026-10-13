import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createPgliteDb,
  DrizzleTeamMembershipReader,
  workspaceMemberships,
  workspaces,
  type AeraDatabase,
  type PgliteDb,
} from './index'

let db: PgliteDb
let close: () => Promise<void>
let reader: DrizzleTeamMembershipReader

const workspaceId = 'ws_team_reader'
const foreignWorkspaceId = 'ws_team_reader_foreign'

beforeEach(async () => {
  ;({ db, close } = await createPgliteDb())
  reader = new DrizzleTeamMembershipReader(db as unknown as AeraDatabase)
  await db.insert(workspaces).values([
    {
      id: workspaceId,
      name: 'Team Reader Workspace',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    },
    {
      id: foreignWorkspaceId,
      name: 'Foreign Team Workspace',
      baseCurrency: 'RUB',
      timezone: 'Europe/Moscow',
      locale: 'ru-RU',
    },
  ])
})

afterEach(async () => close())

describe('DrizzleTeamMembershipReader', () => {
  it('returns an empty roster when the workspace has no membership rows', async () => {
    await expect(reader.listWorkspaceMemberships(workspaceId)).resolves.toEqual([])
  })

  it('scopes by workspace and preserves lifecycle truth in stable created/id order', async () => {
    await db.insert(workspaceMemberships).values([
      {
        id: 'mem_team_owner',
        workspaceId,
        userId: 'user_owner',
        role: 'owner',
        status: 'active',
        invitedAt: null,
        joinedAt: '2026-10-01T09:00:00.000Z',
        createdAt: '2026-10-01T09:00:00.000Z',
      },
      {
        id: 'mem_team_admin_b',
        workspaceId,
        userId: 'user_admin_b',
        role: 'admin',
        status: 'invited',
        invitedAt: '2026-10-02T09:00:00.000Z',
        joinedAt: null,
        createdAt: '2026-10-02T09:00:00.000Z',
      },
      {
        id: 'mem_team_admin_a',
        workspaceId,
        userId: 'user_admin_a',
        role: 'admin',
        status: 'suspended',
        invitedAt: '2026-10-01T10:00:00.000Z',
        joinedAt: '2026-10-02T08:00:00.000Z',
        createdAt: '2026-10-02T09:00:00.000Z',
      },
      {
        id: 'mem_foreign',
        workspaceId: foreignWorkspaceId,
        userId: 'user_foreign',
        role: 'owner',
        status: 'active',
        invitedAt: null,
        joinedAt: '2026-09-01T00:00:00.000Z',
        createdAt: '2026-09-01T00:00:00.000Z',
      },
    ])

    const result = await reader.listWorkspaceMemberships(workspaceId)

    expect(result).toEqual([
      {
        id: 'mem_team_owner',
        workspaceId,
        userId: 'user_owner',
        role: 'owner',
        status: 'active',
        invitedAt: null,
        joinedAt: '2026-10-01T09:00:00.000Z',
        createdAt: '2026-10-01T09:00:00.000Z',
      },
      {
        id: 'mem_team_admin_a',
        workspaceId,
        userId: 'user_admin_a',
        role: 'admin',
        status: 'suspended',
        invitedAt: '2026-10-01T10:00:00.000Z',
        joinedAt: '2026-10-02T08:00:00.000Z',
        createdAt: '2026-10-02T09:00:00.000Z',
      },
      {
        id: 'mem_team_admin_b',
        workspaceId,
        userId: 'user_admin_b',
        role: 'admin',
        status: 'invited',
        invitedAt: '2026-10-02T09:00:00.000Z',
        joinedAt: null,
        createdAt: '2026-10-02T09:00:00.000Z',
      },
    ])
    expect(result.some((membership) => membership.workspaceId === foreignWorkspaceId)).toBe(false)
  })
})
