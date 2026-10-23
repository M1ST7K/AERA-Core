import { describe, expect, it } from 'vitest'
import {
  decideRecordAccess,
  explainAccess,
  matchesRecordListFilter,
  parseAccessGrants,
  recordListFilter,
  resolveScope,
  teammatesOf,
  type AccessActor,
  type AccessScope,
  type AccessTeam,
  type RecordPermissionSet,
} from './record-access'

const at = '2026-10-22T20:00:00.000Z'
const line = (
  read: AccessScope,
  create: AccessScope,
  update: AccessScope,
  del: AccessScope,
  exp: AccessScope,
) => ({ read, create, update, delete: del, export: exp })

const salesSet: RecordPermissionSet = {
  id: 'pset_sales',
  workspaceId: 'ws',
  name: 'Продажи',
  description: '',
  grants: {
    deal: line('team', 'own', 'own', 'none', 'none'),
    '*': line('all', 'own', 'own', 'own', 'none'),
  },
  createdAt: at,
  updatedAt: at,
}

const teams: AccessTeam[] = [
  {
    id: 'team_a',
    workspaceId: 'ws',
    name: 'A',
    memberUserIds: ['u1', 'u2'],
    createdAt: at,
    updatedAt: at,
  },
  {
    id: 'team_b',
    workspaceId: 'ws',
    name: 'B',
    memberUserIds: ['u3'],
    createdAt: at,
    updatedAt: at,
  },
]

const actor = (overrides: Partial<AccessActor> = {}): AccessActor => ({
  userId: 'u1',
  role: 'member',
  teamIds: ['team_a'],
  permissionSet: salesSet,
  ...overrides,
})

describe('record access policy', () => {
  it('never limits the owner, even with a set assigned', () => {
    expect(resolveScope(actor({ role: 'owner' }), 'deal', 'delete')).toMatchObject({
      scope: 'all',
      source: 'owner',
    })
  })

  it('uses the object line first, then the * line, then the role default', () => {
    expect(resolveScope(actor(), 'deal', 'read')).toMatchObject({ scope: 'team', grantKey: 'deal' })
    expect(resolveScope(actor(), 'contact', 'read')).toMatchObject({ scope: 'all', grantKey: '*' })
    expect(resolveScope(actor({ permissionSet: null }), 'deal', 'export')).toMatchObject({
      scope: 'none',
      source: 'role_default',
    })
  })

  it('decides own, team and none scopes against the record owner and team', () => {
    const dir = teammatesOf('u1', teams)
    expect(dir.teammateIds).toEqual(['u1', 'u2'])
    expect(
      decideRecordAccess(actor(), 'deal', 'read', { ownerId: 'u2', teamId: null }, dir).allowed,
    ).toBe(true)
    expect(
      decideRecordAccess(actor(), 'deal', 'read', { ownerId: 'u3', teamId: null }, dir),
    ).toMatchObject({
      allowed: false,
      reason: 'NOT_IN_TEAM',
    })
    expect(
      decideRecordAccess(actor(), 'deal', 'read', { ownerId: null, teamId: 'team_a' }, dir).allowed,
    ).toBe(true)
    expect(
      decideRecordAccess(actor(), 'deal', 'update', { ownerId: 'u2', teamId: null }, dir),
    ).toMatchObject({
      allowed: false,
      reason: 'NOT_OWNER',
    })
    expect(
      decideRecordAccess(actor(), 'deal', 'delete', { ownerId: 'u1', teamId: null }, dir),
    ).toMatchObject({
      allowed: false,
      reason: 'SCOPE_NONE',
    })
  })

  it('builds a list filter that matches exactly the records a single decision allows', () => {
    const dir = teammatesOf('u1', teams)
    const filter = recordListFilter(actor(), 'deal', dir)
    expect(filter).toEqual({ kind: 'owned_by', ownerIds: ['u1', 'u2'], teamIds: ['team_a'] })
    const records = [
      { ownerId: 'u1', teamId: null },
      { ownerId: 'u2', teamId: 'team_b' },
      { ownerId: 'u3', teamId: null },
      { ownerId: 'u3', teamId: 'team_a' },
      { ownerId: null, teamId: null },
    ]
    for (const record of records)
      expect(matchesRecordListFilter(filter, record)).toBe(
        decideRecordAccess(actor(), 'deal', 'read', record, dir).allowed,
      )
    expect(recordListFilter(actor({ role: 'admin', permissionSet: null }), 'deal', dir)).toEqual({
      kind: 'all',
    })
  })

  it('accepts complete grant lines and rejects unknown objects, gaps and writes wider than read', () => {
    expect(parseAccessGrants({ deal: line('all', 'all', 'own', 'own', 'none') }).ok).toBe(true)
    expect(
      parseAccessGrants({ 'custom:vehicle': line('own', 'own', 'own', 'own', 'own') }).ok,
    ).toBe(true)
    expect(parseAccessGrants({})).toEqual({
      ok: false,
      issues: [{ field: 'grants', code: 'REQUIRED' }],
    })
    expect(parseAccessGrants({ invoice: line('all', 'all', 'all', 'all', 'all') })).toMatchObject({
      ok: false,
      issues: [{ field: 'grants.invoice', code: 'UNSUPPORTED' }],
    })
    expect(parseAccessGrants({ deal: { read: 'all', create: 'all' } })).toMatchObject({
      ok: false,
      issues: [
        { field: 'grants.deal.update', code: 'REQUIRED' },
        { field: 'grants.deal.delete' },
        { field: 'grants.deal.export' },
      ],
    })
    expect(parseAccessGrants({ deal: line('own', 'own', 'all', 'own', 'own') })).toMatchObject({
      ok: false,
      issues: [{ field: 'grants.deal.update', code: 'INVALID' }],
    })
    expect(
      parseAccessGrants({ deal: { ...line('all', 'all', 'all', 'all', 'all'), bulk: 'all' } }).ok,
    ).toBe(false)
  })

  it('explains who reaches every record, so a refusal can name whom to ask', () => {
    const explanation = explainAccess(actor(), 'deal', 'export', [salesSet])
    expect(explanation.resolved).toMatchObject({ scope: 'none', source: 'permission_set' })
    expect(explanation.grantedToAllBy).toEqual([
      { kind: 'role', role: 'owner' },
      { kind: 'role', role: 'admin' },
    ])
  })
})
