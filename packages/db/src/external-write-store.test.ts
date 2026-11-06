import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import { connections, workspaces } from './schema'
import { externalWriteEvents, externalWriteProposals } from './external-write-schema'
import { DrizzleExternalWriteApprovalStore, type PreparedExternalWrite } from './external-write-store'

const NOW = '2026-11-06T10:00:00.000Z'
const key = Buffer.alloc(32, 37).toString('base64')
const draft: PreparedExternalWrite = {
  workspaceId: 'ws_a', actorId: 'person_a', connectionId: 'conn_a',
  providerKey: 'bitrix24', operation: 'update', targetId: 'deal_17',
  providerVersion: 'version-8',
  providerRequest: { method: 'POST', path: '/crm.deal.update.json', body: { ID: '17', ASSIGNED_BY_ID: '23' } },
  preview: { system: 'Bitrix24', record: 'deal_17', before: { assignee: '22' }, after: { assignee: '23' } },
  now: NOW,
  canWriteWorkspace: true, providerHasWritePermission: true, providerTargetResolved: true,
}

async function seeded() {
  const ctx = await createPgliteDb()
  await ctx.db.insert(workspaces).values([
    { id: 'ws_a', name: 'A', baseCurrency: 'RUB', timezone: 'Europe/Moscow', locale: 'ru' },
    { id: 'ws_b', name: 'B', baseCurrency: 'RUB', timezone: 'Europe/Moscow', locale: 'ru' },
  ])
  await ctx.db.insert(connections).values([
    {
      id: 'conn_a', workspaceId: 'ws_a', kind: 'business', position: 1,
      providerKey: 'rest-api', providerVersion: '1.0.0',
      displayName: 'Test connection', accountDescriptor: 'bitrix24.example',
      category: 'crm', capabilities: {}, config: { template: 'bitrix24' }, status: 'healthy',
    },
    {
      id: 'conn_b', workspaceId: 'ws_b', kind: 'business', position: 1,
      providerKey: 'rest-api', providerVersion: '1.0.0',
      displayName: 'Other tenant', accountDescriptor: 'other.example',
      category: 'crm', capabilities: {}, config: { template: 'bitrix24' }, status: 'healthy',
    },
  ])
  return { ...ctx, store: new DrizzleExternalWriteApprovalStore(ctx.db, key) }
}

describe('ADR-023 encrypted durable proposals', () => {
  it('migration 0076 is rerunnable and can be rolled back in isolated preproduction', async () => {
    const client = new PGlite()
    try {
      await client.exec('CREATE TABLE workspaces (id text PRIMARY KEY); CREATE TABLE connections (id text PRIMARY KEY);')
      const sql = (await readFile(new URL('../migrations/0076_external_write_approval.sql', import.meta.url), 'utf8'))
        .replaceAll('--> statement-breakpoint', '')
        .replaceAll('"public".', '')
      await client.exec(sql)
      await client.exec(sql)
      await client.exec('DROP TABLE external_write_events; DROP TABLE external_write_proposals;')
      const result = await client.query(
        "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'external_write_%'",
      )
      expect(result.rows).toHaveLength(0)
    } finally { await client.close() }
  })

  it('encrypts exact preview/request at rest and needs a later separate confirmation', async () => {
    const { db, store, close } = await seeded()
    try {
      const proposal = await store.prepare(draft)
      const records = await db.select().from(externalWriteProposals)
      expect(records).toHaveLength(1)
      expect(records[0]?.state).toBe('draft')
      expect(records[0]?.requestCiphertext).not.toContain('ASSIGNED_BY_ID')
      expect(records[0]?.previewCiphertext).not.toContain('assignee')
      expect(records[0]?.exactPayloadHash).toMatch(/^[a-f0-9]{64}$/)
      const confirm = (at: string, changed: object = {}) => store.confirm({
        proposalId: proposal.proposalId, workspaceId: 'ws_a', actorId: 'person_a',
        exactPayloadHash: proposal.exactPayloadHash, at, sessionActive: true,
        canWriteWorkspace: true, ...changed,
      })
      expect(await confirm('2026-11-06T10:00:01.000Z')).toBe(false)
      expect(await store.present(proposal.proposalId, 'ws_b', 'person_a', '2026-11-06T10:00:01.000Z')).toBeNull()
      expect(await store.present(proposal.proposalId, 'ws_a', 'person_b', '2026-11-06T10:00:01.000Z')).toBeNull()
      const preview = await store.present(proposal.proposalId, 'ws_a', 'person_a', '2026-11-06T10:00:02.000Z')
      expect(preview?.preview).toEqual(draft.preview)
      expect(await store.present(proposal.proposalId, 'ws_a', 'person_a', '2026-11-06T10:00:03.000Z')).toBeNull()
      expect(await confirm('2026-11-06T10:00:02.000Z')).toBe(false)
      expect(await confirm('2026-11-06T10:00:03.000Z', { exactPayloadHash: 'forged' })).toBe(false)
      expect(await confirm('2026-11-06T10:00:03.000Z', { actorId: 'person_b' })).toBe(false)
      expect(await confirm('2026-11-06T10:00:03.000Z', { sessionActive: false })).toBe(false)
      expect(await confirm('2026-11-06T10:00:03.000Z')).toBe(true)
      expect(await confirm('2026-11-06T10:00:04.000Z')).toBe(false)
      const events = await db.select().from(externalWriteEvents)
      expect(events.map((event) => event.event)).toEqual(['prepared', 'presented', 'confirmed'])
    } finally { await close() }
  })

  it('atomic claim is one-time and rejects wrong target, version, tenant, credentials and stale scope', async () => {
    const { store, close } = await seeded()
    try {
      const proposal = await store.prepare(draft)
      await store.present(proposal.proposalId, 'ws_a', 'person_a', '2026-11-06T10:00:01.000Z')
      await store.confirm({
        proposalId: proposal.proposalId, workspaceId: 'ws_a', actorId: 'person_a',
        exactPayloadHash: proposal.exactPayloadHash, at: '2026-11-06T10:00:02.000Z',
        sessionActive: true, canWriteWorkspace: true,
      })
      const claim = {
        proposalId: proposal.proposalId, workspaceId: 'ws_a', actorId: 'person_a',
        connectionId: 'conn_a', providerKey: 'bitrix24', operation: 'update' as const,
        targetId: 'deal_17', providerVersion: 'version-8',
        exactPayloadHash: proposal.exactPayloadHash,
        now: '2026-11-06T10:00:03.000Z',
        canWriteWorkspace: true, providerHasWritePermission: true,
        providerVersionMatches: true, sessionActive: true, workspaceActive: true,
      }
      for (const forged of [
        { workspaceId: 'ws_b' }, { actorId: 'person_b' },
        { connectionId: 'conn_b' }, { providerKey: 'salesforce' },
        { targetId: 'deal_18' }, { providerVersion: 'version-9' },
        { exactPayloadHash: 'forged' }, { canWriteWorkspace: false },
        { providerHasWritePermission: false }, { providerVersionMatches: false },
        { sessionActive: false }, { workspaceActive: false },
        { now: '2026-11-06T10:05:01.000Z' },
      ]) expect(await store.claim({ ...claim, ...forged })).toBeNull()
      const [a, b] = await Promise.all([store.claim(claim), store.claim(claim)])
      expect([a, b].filter(Boolean)).toHaveLength(1)
      expect((a ?? b)?.request).toEqual(draft.providerRequest)
      expect(await store.claim(claim)).toBeNull()
      expect(await store.finish({
        proposalId: proposal.proposalId, workspaceId: 'ws_a', actorId: 'person_a',
        at: '2026-11-06T10:00:04.000Z', outcome: 'unknown',
      })).toBe(true)
      expect(await store.claim(claim)).toBeNull()
      expect(await store.finish({
        proposalId: proposal.proposalId, workspaceId: 'ws_a', actorId: 'person_a',
        at: '2026-11-06T10:00:05.000Z', outcome: 'succeeded',
      })).toBe(false)
      expect((await store.audit('ws_a', proposal.proposalId)).map((a) => a.event))
        .toEqual(['prepared', 'presented', 'confirmed', 'claimed', 'unknown'])
      expect(await store.audit('ws_b', proposal.proposalId)).toEqual([])
    } finally { await close() }
  })

  it('never prepares without consent capability or across workspace connections; rejected approval stays inert', async () => {
    const { store, close } = await seeded()
    try {
      for (const changes of [
        { canWriteWorkspace: false }, { providerHasWritePermission: false },
        { providerTargetResolved: false }, { connectionId: 'conn_b' },
        { providerKey: 'salesforce' },
        { providerVersion: '' },
      ]) await expect(store.prepare({ ...draft, ...changes })).rejects.toThrow()
      const proposal = await store.prepare(draft)
      await store.present(proposal.proposalId, 'ws_a', 'person_a', '2026-11-06T10:00:01.000Z')
      expect(await store.reject({
        proposalId: proposal.proposalId, workspaceId: 'ws_b', actorId: 'person_a',
        at: '2026-11-06T10:00:02.000Z',
      })).toBe(false)
      expect(await store.reject({
        proposalId: proposal.proposalId, workspaceId: 'ws_a', actorId: 'person_a',
        at: '2026-11-06T10:00:02.000Z',
      })).toBe(true)
      expect(await store.confirm({
        proposalId: proposal.proposalId, workspaceId: 'ws_a', actorId: 'person_a',
        exactPayloadHash: proposal.exactPayloadHash,
        at: '2026-11-06T10:00:03.000Z',
        sessionActive: true, canWriteWorkspace: true,
      })).toBe(false)
    } finally { await close() }
  })
})
