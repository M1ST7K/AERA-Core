import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import * as s from './schema'
import { DrizzleExternalWriteApprovalStore, newExternalWriteProposal } from './external-write-store'

const presentedAt = '2026-11-06T12:00:00.000Z'
const confirmedAt = '2026-11-06T12:01:00.000Z'
const claimedAt = '2026-11-06T12:02:00.000Z'

async function initialized() {
  const pg = await createPgliteDb()
  await pg.db.insert(s.workspaces).values({
    id: 'ws_a',
    name: 'A',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
  })
  await pg.db.insert(s.connections).values({
    id: 'conn_a',
    workspaceId: 'ws_a',
    kind: 'business',
    position: 0,
    providerKey: 'rest-api',
    providerVersion: '1',
    displayName: 'Test CRM',
    accountDescriptor: 'test',
    category: 'crm',
    capabilities: {},
    config: { template: 'bitrix24' },
    status: 'healthy',
  })
  return { pg, store: new DrizzleExternalWriteApprovalStore(pg.db as never) }
}

const action = () =>
  newExternalWriteProposal({
    workspaceId: 'ws_a',
    actorId: 'actor_a',
    connectionId: 'conn_a',
    providerKey: 'bitrix24',
    operation: 'update',
    targetId: 'deal-1',
    exactPayloadHash: 'a'.repeat(64),
    expectedVersion: 'etag:1',
    presentedAt,
    expiresAt: '2026-11-06T12:05:00.000Z',
  })

describe('0076 external CRM approval ledger (Postgres CAS)', () => {
  it('prevents raw requests, wrong actor, replay and altered actions', async () => {
    const { pg, store } = await initialized()
    try {
      const p = action()
      await store.prepare(p)
      const claim = {
        ...p,
        proposalId: p.id,
        now: claimedAt,
        canWriteWorkspace: true,
        providerHasWritePermission: true,
        providerVersionMatches: true,
        sessionActive: true,
        workspaceActive: true,
      }
      expect(await store.claim(claim)).toBe(false)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: 'intruder',
          confirmedAt,
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(false)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt: presentedAt,
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(false)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt,
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(true)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt,
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(false)
      expect(await store.claim({ ...claim, exactPayloadHash: 'b'.repeat(64) })).toBe(false)
      expect(await store.claim({ ...claim, actorId: 'intruder' })).toBe(false)
      expect(await store.claim({ ...claim, expectedVersion: 'etag:stale' })).toBe(false)
      expect(await store.claim({ ...claim, canWriteWorkspace: false })).toBe(false)
      expect(await store.claim({ ...claim, providerHasWritePermission: false })).toBe(false)
      expect(await store.claim({ ...claim, providerVersionMatches: false })).toBe(false)
      expect(await store.claim({ ...claim, sessionActive: false })).toBe(false)
      expect(await store.claim({ ...claim, workspaceActive: false })).toBe(false)
      expect(await store.claim(claim)).toBe(true)
      expect(await store.claim(claim)).toBe(false)
      expect((await store.get('ws_a', p.id, p.actorId))?.status).toBe('claimed')
      expect(await store.get('ws_b', p.id, p.actorId)).toBeNull()
      expect(
        await store.settle({
          workspaceId: 'ws_a',
          proposalId: p.id,
          status: 'unknown',
          at: '2026-11-06T12:03:00.000Z',
        }),
      ).toBe(true)
      expect(await store.claim(claim)).toBe(false)
      expect(
        await store.settle({
          workspaceId: 'ws_a',
          proposalId: p.id,
          status: 'succeeded',
          at: '2026-11-06T12:04:00.000Z',
        }),
      ).toBe(false)
    } finally {
      await pg.close()
    }
  })

  it('rejects cross-tenant/provider prepare and missing live source at claim time', async () => {
    const { pg, store } = await initialized()
    try {
      const p = action()
      await expect(store.prepare({ ...p, providerKey: 'hubspot' })).rejects.toThrow(
        'EXTERNAL_WRITE_CONNECTION_MISMATCH',
      )
      await expect(store.prepare({ ...p, connectionId: 'conn_other' })).rejects.toThrow(
        'EXTERNAL_WRITE_CONNECTION_MISMATCH',
      )
      await store.prepare(p)
      expect(await store.get('ws_a', p.id, 'other_actor')).toBeNull()
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt,
          exactPayloadHash: 'b'.repeat(64),
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(false)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt,
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: false,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(false)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt,
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(true)
      // Confirmation binds to the original provider even if the source is
      // reassigned to another template while the customer is considering it.
      await pg.db
        .update(s.connections)
        .set({ config: { template: 'moysklad' } })
        .where(eq(s.connections.id, 'conn_a'))
      const approvedClaim = {
        ...p,
        proposalId: p.id,
        now: claimedAt,
        canWriteWorkspace: true,
        providerHasWritePermission: true,
        providerVersionMatches: true,
        sessionActive: true,
        workspaceActive: true,
      }
      expect(await store.claim(approvedClaim)).toBe(false)
      await pg.db
        .update(s.connections)
        .set({
          config: { template: 'bitrix24' },
          status: 'degraded',
        })
        .where(eq(s.connections.id, 'conn_a'))
      expect(await store.claim(approvedClaim)).toBe(false)
      await pg.db
        .update(s.connections)
        .set({ status: 'disconnected' })
        .where(eq(s.connections.id, 'conn_a'))
      expect(
        await store.claim({
          ...p,
          proposalId: p.id,
          now: claimedAt,
          canWriteWorkspace: true,
          providerHasWritePermission: true,
          providerVersionMatches: true,
          sessionActive: true,
          workspaceActive: true,
        }),
      ).toBe(false)
    } finally {
      await pg.close()
    }
  })

  it('rejects expired proposals and refuses re-approval after revocation', async () => {
    const { pg, store } = await initialized()
    try {
      const p = action()
      await store.prepare(p)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt: '2026-11-06T12:06:00.000Z',
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(false)
      expect(
        await store.reject({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
        }),
      ).toBe(true)
      expect(
        await store.confirm({
          workspaceId: p.workspaceId,
          proposalId: p.id,
          actorId: p.actorId,
          confirmedAt,
          exactPayloadHash: p.exactPayloadHash,
          sessionActive: true,
          workspaceActive: true,
          canWriteWorkspace: true,
        }),
      ).toBe(false)
      expect((await store.get('ws_a', p.id, p.actorId))?.status).toBe('rejected')
    } finally {
      await pg.close()
    }
  })

  it('validates immutable server proposal digest and TTL', () => {
    expect(() =>
      newExternalWriteProposal({
        ...action(),
        exactPayloadHash: 'invalid',
      }),
    ).toThrow('Untrusted external write preview')
    expect(() =>
      newExternalWriteProposal({
        ...action(),
        expiresAt: '2026-11-06T15:00:00.000Z',
      }),
    ).toThrow('Untrusted external write preview')
  })
})
