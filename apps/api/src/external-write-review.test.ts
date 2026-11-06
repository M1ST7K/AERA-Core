import { describe, expect, it, vi } from 'vitest'
import {
  createPgliteDb, DrizzleExternalWriteApprovalStore,
} from '@aera/db'
import * as schema from '@aera/db'
import {
  executeApprovedExternalWriteOnce,
  type TrustedExternalWrite,
  type TrustedExternalWriteAdapter,
} from './external-write-executor'
import {
  confirmReviewedExternalWrite,
  prepareReviewedExternalWrite,
  type ExternalWritePreviewAdapter,
  type ExternalWriteSelector,
} from './external-write-review'

const t0 = '2026-11-06T12:00:00.000Z'
const t1 = '2026-11-06T12:01:00.000Z'
const t2 = '2026-11-06T12:02:00.000Z'
const now = (s: string) => () => new Date(s)
const wire: TrustedExternalWrite = {
  workspaceId: 'ws_review', actorId: 'user_review', connectionId: 'conn_review',
  providerKey: 'bitrix24', operation: 'update', targetId: 'deal-1',
  expectedVersion: 'etag:v7',
  request: {
    method: 'PATCH', path: '/crm/deals/1',
    body: { assignee_id: 99 },
  },
}
const { request: _request, ...selector } = wire
void _request
const scope: ExternalWriteSelector = selector
const allowed = {
  canWriteWorkspace: true, providerHasWritePermission: true,
  providerVersionMatches: true, sessionActive: true, workspaceActive: true,
}
async function fixture() {
  const pg = await createPgliteDb()
  await pg.db.insert(schema.workspaces).values({
    id: scope.workspaceId, name: 'Fixture', timezone: 'Europe/Moscow',
    baseCurrency: 'RUB', locale: 'ru',
  })
  await pg.db.insert(schema.connections).values({
    id: scope.connectionId, workspaceId: scope.workspaceId,
    providerKey: 'rest-api', providerVersion: '1',
    kind: 'business', position: 0,
    displayName: 'Test CRM', accountDescriptor: 'fixture',
    category: 'crm', capabilities: {}, status: 'healthy',
    config: { template: scope.providerKey },
  })
  const store = new DrizzleExternalWriteApprovalStore(pg.db as never)
  const resolve = vi.fn<ExternalWritePreviewAdapter['resolve']>()
    .mockImplementation(async () => ({
      write: structuredClone(wire),
      changes: [{ field: 'assignee_id', before: 44, after: 99 }],
      consequence: 'Changes the responsible manager of this deal',
      irreversible: false,
    }))
  const verifyFresh = vi.fn<TrustedExternalWriteAdapter['verifyFresh']>()
    .mockResolvedValue(allowed)
  const adapter: ExternalWritePreviewAdapter = { resolve, verifyFresh }
  const prepare = () => prepareReviewedExternalWrite({
    store, selector: scope, adapter, now: now(t0),
  })
  return { pg, store, resolve, verifyFresh, adapter, prepare }
}

describe('Core internal two-interaction CRM review service', () => {
  it('prepares verified field diff without writing; confirms only later with same actor/digest', async () => {
    const f = await fixture()
    try {
      const preview = await f.prepare()
      expect(preview).toMatchObject({
        executed: false, actorId: scope.actorId, providerKey: scope.providerKey,
        targetId: scope.targetId, expectedVersion: wire.expectedVersion,
        changes: [{ field: 'assignee_id', before: 44, after: 99 }],
      })
      expect(preview?.exactPayloadHash).toMatch(/^[a-f0-9]{64}$/)
      if (!preview) throw new Error('Missing preview')
      const confirm = (actorId: string, hash: string, at: string) =>
        confirmReviewedExternalWrite({
          store: f.store, workspaceId: scope.workspaceId,
          actorId, proposalId: preview.proposalId, exactPayloadHash: hash,
          authority: { sessionActive: true, workspaceActive: true,
            canWriteWorkspace: true }, now: now(at),
        })
      expect(await confirm(scope.actorId, preview.exactPayloadHash, t0)).toBe(false)
      expect(await confirm('intruder', preview.exactPayloadHash, t1)).toBe(false)
      expect(await confirm(scope.actorId, 'b'.repeat(64), t1)).toBe(false)
      expect(await confirm(scope.actorId, preview.exactPayloadHash, t1)).toBe(true)
      expect(await confirm(scope.actorId, preview.exactPayloadHash, t1)).toBe(false)
      // The separately approved proposal alone still does not execute a change.
      expect((await f.store.get(scope.workspaceId, preview.proposalId, scope.actorId))?.status)
        .toBe('approved')
      const send = vi.fn<TrustedExternalWriteAdapter['send']>()
        .mockResolvedValue('succeeded')
      expect(await executeApprovedExternalWriteOnce({
        store: f.store, proposalId: preview.proposalId,
        write: wire, adapter: { verifyFresh: f.verifyFresh, send }, now: now(t2),
      })).toEqual({ status: 'succeeded' })
      expect(send).toHaveBeenCalledTimes(1)
      expect(await executeApprovedExternalWriteOnce({
        store: f.store, proposalId: preview.proposalId,
        write: wire, adapter: { verifyFresh: f.verifyFresh, send }, now: now(t2),
      })).toEqual({ status: 'blocked' })
      expect(send).toHaveBeenCalledTimes(1)
    } finally { await f.pg.close() }
  })

  it('denies unsafe, ambiguous or unauthorized proposed changes before ledger prepare', async () => {
    const f = await fixture()
    try {
      f.resolve.mockResolvedValueOnce({
        write: { ...wire, actorId: 'other' },
        changes: [{ field: 'assignee_id', before: 44, after: 99 }],
        consequence: 'Change responsible manager', irreversible: false,
      })
      expect(await f.prepare()).toBeNull()
      f.resolve.mockResolvedValueOnce({
        write: wire,
        changes: [{ field: 'assignee_id', before: 99, after: 99 }],
        consequence: 'No actual change', irreversible: false,
      })
      expect(await f.prepare()).toBeNull()
      f.resolve.mockResolvedValueOnce({
        write: wire,
        changes: [{ field: 'assignee_id', before: 44, after: 99 }],
        consequence: 'Irreversible action', irreversible: true,
      })
      expect(await f.prepare()).toBeNull()
      f.verifyFresh.mockResolvedValueOnce({ ...allowed, workspaceActive: false })
      expect(await f.prepare()).toBeNull()
      const prepared = await f.store.get(scope.workspaceId, 'no-preview', scope.actorId)
      expect(prepared).toBeNull()
      expect(await confirmReviewedExternalWrite({
        store: f.store, workspaceId: scope.workspaceId, actorId: scope.actorId,
        proposalId: 'fake', exactPayloadHash: 'a'.repeat(64),
        authority: { sessionActive: false, workspaceActive: true, canWriteWorkspace: true },
        now: now(t1),
      })).toBe(false)
    } finally { await f.pg.close() }
  })

  it('freezes a copy of provider wire before awaited fresh checks', async () => {
    const f = await fixture()
    try {
      f.verifyFresh.mockImplementationOnce(async (checked) => {
        expect(Object.isFrozen(checked)).toBe(true)
        expect(Object.isFrozen(checked.request)).toBe(true)
        expect(Object.isFrozen(checked.request.body)).toBe(true)
        expect(() => {
          (checked.request.body as { assignee_id: number }).assignee_id = 33
        }).toThrow()
        return allowed
      })
      const preview = await f.prepare()
      expect(preview?.executed).toBe(false)
      expect(preview?.changes[0]?.after).toBe(99)
    } finally { await f.pg.close() }
  })
})
