import { describe, expect, it, vi } from 'vitest'
import { createPgliteDb, DrizzleExternalWriteApprovalStore, newExternalWriteProposal } from '@aera/db'
import * as schema from '@aera/db'
import {
  exactExternalWriteHash,
  executeApprovedExternalWriteOnce,
  type TrustedExternalWrite,
  type TrustedExternalWriteAdapter,
} from './external-write-executor'

const presentedAt = '2026-11-06T11:00:00.000Z'
const confirmedAt = '2026-11-06T11:01:00.000Z'
const now = () => new Date('2026-11-06T11:02:00.000Z')
const authority = {
  canWriteWorkspace: true, providerHasWritePermission: true,
  providerVersionMatches: true, sessionActive: true, workspaceActive: true,
}
const write: TrustedExternalWrite = {
  workspaceId: 'ws_write', actorId: 'actor_1', connectionId: 'conn_write',
  providerKey: 'bitrix24', operation: 'update',
  targetId: 'deal-5', expectedVersion: 'etag:1',
  request: {
    method: 'PATCH', path: '/crm/deals/5',
    body: { assignee: 7, fields: { priority: 'high' } },
  },
}

async function fixture() {
  const pg = await createPgliteDb()
  await pg.db.insert(schema.workspaces).values({
    id: write.workspaceId, name: 'Fixture', baseCurrency: 'RUB',
    timezone: 'Europe/Moscow', locale: 'ru',
  })
  await pg.db.insert(schema.connections).values({
    id: write.connectionId, workspaceId: write.workspaceId,
    kind: 'business', position: 0, providerKey: 'rest-api',
    providerVersion: '1', displayName: 'Fixture CRM', accountDescriptor: 'test',
    category: 'crm', capabilities: {}, status: 'healthy',
    config: { template: write.providerKey },
  })
  const store = new DrizzleExternalWriteApprovalStore(pg.db as never)
  const { request: _request, ...scope } = write
  void _request
  const proposal = newExternalWriteProposal({
    ...scope, exactPayloadHash: exactExternalWriteHash(write),
    presentedAt, expiresAt: '2026-11-06T11:05:00.000Z',
  })
  await store.prepare(proposal)
  const confirm = () => store.confirm({
    workspaceId: write.workspaceId, actorId: write.actorId,
    proposalId: proposal.id, exactPayloadHash: proposal.exactPayloadHash,
    confirmedAt, sessionActive: true, workspaceActive: true,
    canWriteWorkspace: true,
  })
  const verifyFresh = vi.fn<TrustedExternalWriteAdapter['verifyFresh']>()
    .mockResolvedValue(authority)
  const send = vi.fn<TrustedExternalWriteAdapter['send']>()
    .mockResolvedValue('succeeded')
  const adapter: TrustedExternalWriteAdapter = { verifyFresh, send }
  const run = (exactWrite = write) => executeApprovedExternalWriteOnce({
    store, proposalId: proposal.id, write: exactWrite, adapter, now,
  })
  return { pg, store, proposal, confirm, verifyFresh, send, run }
}

describe('Core server-only confirmed external-write executor', () => {
  it('never calls a provider on the original instruction; executes once only after later approval', async () => {
    const f = await fixture()
    try {
      expect(await f.run()).toEqual({ status: 'blocked' })
      expect(f.verifyFresh).not.toHaveBeenCalled()
      expect(f.send).not.toHaveBeenCalled()
      expect(await f.confirm()).toBe(true)
      expect(await f.run()).toEqual({ status: 'succeeded' })
      expect(f.send).toHaveBeenCalledTimes(1)
      expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
        proposalId: f.proposal.id, idempotencyKey: f.proposal.id,
        expectedVersion: 'etag:1',
      }))
      expect((await f.store.get(write.workspaceId, f.proposal.id, write.actorId))?.status)
        .toBe('succeeded')
      expect(await f.run()).toEqual({ status: 'blocked' })
      expect(f.send).toHaveBeenCalledTimes(1)
    } finally { await f.pg.close() }
  })

  it('refuses edited payload, destination and request before consulting provider credentials', async () => {
    const f = await fixture()
    try {
      expect(await f.confirm()).toBe(true)
      const changed = {
        ...write, request: { ...write.request, body: { assignee: 8 } },
      }
      expect(await f.run(changed)).toEqual({ status: 'blocked' })
      expect(await f.run({ ...write, targetId: 'deal-6' })).toEqual({ status: 'blocked' })
      expect(await f.run({ ...write, actorId: 'intruder' })).toEqual({ status: 'blocked' })
      expect(await f.run({
        ...write, request: { ...write.request, path: 'https://evil.example' },
      })).toEqual({ status: 'blocked' })
      expect(f.verifyFresh).not.toHaveBeenCalled()
      expect(f.send).not.toHaveBeenCalled()
    } finally { await f.pg.close() }
  })

  it('checks fresh rights and version, treats provider timeout as unknown without retry', async () => {
    const f = await fixture()
    try {
      expect(await f.confirm()).toBe(true)
      f.verifyFresh.mockResolvedValueOnce({
        ...authority, providerVersionMatches: false,
      }).mockResolvedValueOnce({
        ...authority, canWriteWorkspace: false,
      })
      expect(await f.run()).toEqual({ status: 'blocked' })
      expect(await f.run()).toEqual({ status: 'blocked' })
      expect(f.send).not.toHaveBeenCalled()
      f.send.mockRejectedValueOnce(new Error('Ambiguous provider timeout'))
      expect(await f.run()).toEqual({ status: 'unknown' })
      expect((await f.store.get(write.workspaceId, f.proposal.id, write.actorId))?.status)
        .toBe('unknown')
      expect(await f.run()).toEqual({ status: 'blocked' })
      expect(f.send).toHaveBeenCalledTimes(1)
    } finally { await f.pg.close() }
  })

  it('does not claim a proposal that expires during a slow fresh-provider check', async () => {
    const f = await fixture()
    try {
      expect(await f.confirm()).toBe(true)
      const clock = vi.fn()
        .mockReturnValueOnce(new Date('2026-11-06T11:02:00.000Z'))
        .mockReturnValueOnce(new Date('2026-11-06T11:06:00.000Z'))
      expect(await executeApprovedExternalWriteOnce({
        store: f.store, proposalId: f.proposal.id,
        write, adapter: { verifyFresh: f.verifyFresh, send: f.send },
        now: clock,
      })).toEqual({ status: 'blocked' })
      expect(f.verifyFresh).toHaveBeenCalledTimes(1)
      expect(f.send).not.toHaveBeenCalled()
      expect((await f.store.get(write.workspaceId, f.proposal.id, write.actorId))?.status)
        .toBe('approved')
    } finally { await f.pg.close() }
  })

  it('seals the exact request against provider authorization callback mutation', async () => {
    const f = await fixture()
    try {
      expect(await f.confirm()).toBe(true)
      f.verifyFresh.mockImplementationOnce(async (validated) => {
        expect(Object.isFrozen(validated)).toBe(true)
        expect(Object.isFrozen(validated.request)).toBe(true)
        expect(Object.isFrozen(validated.request.body)).toBe(true)
        expect(() => {
          (validated.request.body as { assignee: number }).assignee = 999
        }).toThrow()
        return authority
      })
      expect(await f.run()).toEqual({ status: 'succeeded' })
      expect(f.send).toHaveBeenCalledWith(expect.objectContaining({
        write: expect.objectContaining({
          request: expect.objectContaining({
            body: expect.objectContaining({ assignee: 7 }),
          }),
        }),
      }))
    } finally { await f.pg.close() }
  })

  it('hashes canonical sorted JSON, exact path, precondition and every changed field', () => {
    expect(exactExternalWriteHash(write)).toBe(exactExternalWriteHash({
      ...write, request: { ...write.request,
        body: { fields: { priority: 'high' }, assignee: 7 } },
    }))
    expect(exactExternalWriteHash(write)).not.toBe(exactExternalWriteHash({
      ...write, expectedVersion: 'etag:2',
    }))
    expect(exactExternalWriteHash(write)).not.toBe(exactExternalWriteHash({
      ...write, request: { ...write.request, path: '/crm/deals/6' },
    }))
    expect(() => exactExternalWriteHash({
      ...write, request: { ...write.request, body: { field: undefined } },
    })).toThrow()
    expect(() => exactExternalWriteHash({
      ...write, expectedVersion: null,
    })).toThrow()
    const sparse: unknown[] = new Array(2)
    sparse[1] = 'hidden'
    expect(() => exactExternalWriteHash({
      ...write, request: { ...write.request, body: sparse },
    })).toThrow()
  })
})
