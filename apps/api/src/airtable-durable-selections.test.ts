import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { MemoryTenantStore } from '@aera/ingestion'
import { CredentialVault } from '@aera/integration-runtime'
import {
  AIRTABLE_SELECTION_LEASE_MS,
  DurableAirtableSelections,
} from './airtable-durable-selections'
import { AIRTABLE_SELECTION_TTL_MS, type AirtableTable } from './airtable-discovery'

const FIRST = 'app11111111111111'
const SECOND = 'app22222222222222'
const start = new Date('2026-11-10T12:00:00.000Z')
const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000)
const table = (number: number): AirtableTable => ({
  id: 'tbl' + String(number).padStart(14, '0'),
  name: 'Test table ' + number,
  fields: [{ id: 'fld11111111111111', name: 'Caption', type: 'singleLineText' }],
  primaryFieldId: 'fld11111111111111',
})

function fixture() {
  const store = new MemoryTenantStore()
  const vault = new CredentialVault({ keyBase64: Buffer.alloc(32, 38).toString('base64') })
  const a = new DurableAirtableSelections(store, vault)
  const b = new DurableAirtableSelections(store, vault)
  const consent = {
    workspaceId: 'ws_owner',
    userId: 'owner',
    credentials: { accessToken: 'super-secret-access-token', refreshToken: 'refresh-secret' },
    grantedScopes: ['data.records:read', 'schema.bases:read'],
    bases: [{ id: FIRST, name: 'Confidential base' }, { id: SECOND, name: 'Other base' }],
  }
  return { store, vault, a, b, consent }
}

describe('Airtable sealed OAuth selection across two API instances', () => {
  it('stores only an opaque ID hash and AES-GCM ciphertext, bound to the workspace', async () => {
    const { a, b, store, vault, consent } = fixture()
    const created = await a.create(consent, start)
    const idHash = createHash('sha256').update(created.selectionId).digest('hex')
    const row = await store.getAirtableSelection(idHash, 'owner', start)
    expect(row?.selectionHash).toBe(idHash)
    expect(row?.sealed.providerKey).toBe('airtable-selection')
    expect(JSON.stringify(row)).not.toContain('super-secret-access-token')
    expect(JSON.stringify(row)).not.toContain('refresh-secret')
    expect(JSON.stringify(row)).not.toContain('Confidential base')
    expect(await b.peek(created.selectionId, 'intruder', start)).toBeNull()
    expect(await b.peek(created.selectionId + '-wrong', 'owner', start)).toBeNull()
    expect((await b.peek(created.selectionId, 'owner', start))?.credentials)
      .toEqual(consent.credentials)
    expect(() => vault.unseal({ ...row!.sealed, workspaceId: 'foreign-workspace' }))
      .toThrow()
    // A misconfigured API replica with another encryption key fails closed.
    const wrongKey = new CredentialVault({
      keyBase64: Buffer.alloc(32, 39).toString('base64'),
    })
    await expect(new DurableAirtableSelections(store, wrongKey).peek(
      created.selectionId, 'owner', start,
    )).rejects.toThrow()
  })

  it('allows two independent instances to discover different bases without losing metadata', async () => {
    const { a, b, consent } = fixture()
    const { selectionId } = await a.create(consent, start)
    expect(await Promise.all([
      a.rememberTables(selectionId, 'owner', FIRST, [table(1)], start),
      b.rememberTables(selectionId, 'owner', SECOND, [table(2)], start),
    ])).toEqual([true, true])
    const read = await b.peek(selectionId, 'owner', start)
    expect(read?.tables[FIRST]?.map((item) => item.id)).toEqual([table(1).id])
    expect(read?.tables[SECOND]?.map((item) => item.id)).toEqual([table(2).id])
    expect(read?.sharedOauthGrantId).toMatch(/^ag_/)
  })

  it('atomically grants only one batch lease, and fences a stale owner after crash recovery', async () => {
    const { a, b, consent } = fixture()
    const { selectionId } = await a.create(consent, start)
    expect(await a.rememberTables(selectionId, 'owner', FIRST, [table(1)], start)).toBe(true)
    const choices = [{ baseId: FIRST, tableId: table(1).id }]
    const twoClaims = await Promise.all([
      a.reserveBatch(selectionId, 'owner', choices, start),
      b.reserveBatch(selectionId, 'owner', choices, start),
    ])
    expect(twoClaims.filter(Boolean)).toHaveLength(1)
    const first = twoClaims.find((grant) => grant !== null)!
    expect(await b.reserveBatch(selectionId, 'intruder', choices, at(1))).toBeNull()
    expect(await b.reserveBatch(selectionId, 'owner', choices, at(4))).toBeNull()
    const recoveredAt = new Date(start.getTime() + AIRTABLE_SELECTION_LEASE_MS + 1)
    const replacement = await b.reserveBatch(selectionId, 'owner', choices, recoveredAt)
    expect(replacement?.reservationKey).toBeDefined()
    expect(replacement?.reservationKey).not.toBe(first.reservationKey)
    expect(await a.commit(selectionId, 'owner', first.reservationKey)).toBe(false)
    expect(await a.release(selectionId, 'owner', at(6), first.reservationKey)).toBe(false)
    expect(await b.commit(selectionId, 'owner', replacement?.reservationKey)).toBe(true)
    expect(await a.peek(selectionId, 'owner', recoveredAt)).toBeNull()
  })

  it('does not purge an expired consent while a legitimate batch still holds its lease', async () => {
    const { a, b, consent } = fixture()
    const { selectionId } = await a.create(consent, start)
    expect(await a.rememberTables(selectionId, 'owner', FIRST, [table(1)], at(8))).toBe(true)
    const selected = [{ baseId: FIRST, tableId: table(1).id }]
    const claimed = await a.reserveBatch(selectionId, 'owner', selected, at(9))
    expect(claimed?.reservationKey).toBeDefined()
    // The session TTL ends at 10 minutes; this in-flight lease expires at 14.
    // Creating another selection after minute 10 may prune old, idle rows only.
    await b.create(consent, at(11))
    // The old request may finish successfully and extend the inactivity window.
    expect(await a.release(selectionId, 'owner', at(11), claimed?.reservationKey))
      .toBe(true)
    const renewed = await b.peek(selectionId, 'owner', at(11))
    expect(renewed?.expiresAt).toBe(at(21).getTime())
    const retried = await b.reserveBatch(selectionId, 'owner', selected, at(11))
    expect(retried?.sharedOauthGrantId).toBe(claimed?.sharedOauthGrantId)
    expect(await b.commit(selectionId, 'owner', retried?.reservationKey)).toBe(true)
  })

  it('renews a live lease without extending OAuth consent or letting a stale owner renew', async () => {
    const { a, b, consent } = fixture()
    const { selectionId } = await a.create(consent, start)
    await a.rememberTables(selectionId, 'owner', FIRST, [table(1)], start)
    const chosen = [{ baseId: FIRST, tableId: table(1).id }]
    const acquired = await a.reserveBatch(selectionId, 'owner', chosen, start)
    expect(await a.renewLease(selectionId, 'owner', acquired?.reservationKey, at(4)))
      .toBe(true)
    expect(await b.reserveBatch(selectionId, 'owner', chosen, at(6))).toBeNull()
    expect((await b.peek(selectionId, 'owner', at(6)))?.expiresAt)
      .toBe(start.getTime() + AIRTABLE_SELECTION_TTL_MS)
    expect(await b.renewLease(selectionId, 'owner', 'wrong-fence', at(7))).toBe(false)
    const replacement = await b.reserveBatch(selectionId, 'owner', chosen, at(9.1))
    expect(replacement?.reservationKey).toBeDefined()
    expect(await a.renewLease(selectionId, 'owner', acquired?.reservationKey, at(9.2)))
      .toBe(false)
    expect(await b.commit(selectionId, 'owner', replacement?.reservationKey)).toBe(true)
  })

  it('keeps one grant across forty-one tables, nine chunks and eighteen simulated minutes', async () => {
    const { a, b, consent } = fixture()
    const { selectionId } = await a.create(consent, start)
    const allTables = Array.from({ length: 41 }, (_, index) => table(index + 1))
    expect(await b.rememberTables(selectionId, 'owner', FIRST, allTables, start)).toBe(true)
    const grants = new Set<string>()
    for (let offset = 0; offset < allTables.length; offset += 5) {
      const current = at(2 * (Math.floor(offset / 5) + 1))
      const chosen = allTables.slice(offset, offset + 5).map((entry) => ({
        baseId: FIRST, tableId: entry.id,
      }))
      const active = await (offset % 2 ? a : b).reserveBatch(
        selectionId, 'owner', chosen, current,
      )
      expect(active?.reservationKey).toBeDefined()
      grants.add(active!.sharedOauthGrantId)
      if (offset + 5 < allTables.length) {
        expect(await a.release(selectionId, 'owner', current, active!.reservationKey))
          .toBe(true)
      } else {
        expect(await b.commit(selectionId, 'owner', active!.reservationKey)).toBe(true)
      }
    }
    expect(grants.size).toBe(1)
    expect(await a.peek(selectionId, 'owner', at(18))).toBeNull()
  })

  it('expires failures or idle sessions and extends TTL only for actual progress', async () => {
    const { a, b, consent } = fixture()
    const { selectionId } = await a.create(consent, start)
    await a.rememberTables(selectionId, 'owner', FIRST, [table(1)], start)
    const chosen = [{ baseId: FIRST, tableId: table(1).id }]
    const first = await b.reserveBatch(selectionId, 'owner', chosen, at(4))
    expect(first).not.toBeNull()
    expect(await b.release(selectionId, 'owner', undefined, first!.reservationKey))
      .toBe(true)
    expect(await a.peek(selectionId, 'owner', at(10))).toBeNull()

    const next = await a.create(consent, start)
    await a.rememberTables(next.selectionId, 'owner', FIRST, [table(1)], start)
    const successful = await b.reserveBatch(next.selectionId, 'owner', chosen, at(4))
    expect(await b.release(next.selectionId, 'owner', at(4), successful?.reservationKey))
      .toBe(true)
    expect((await a.peek(next.selectionId, 'owner', at(11)))?.expiresAt)
      .toBe(start.getTime() + 4 * 60_000 + AIRTABLE_SELECTION_TTL_MS)
    const noProgress = await a.reserveBatch(next.selectionId, 'owner', chosen, at(11))
    expect(await a.release(next.selectionId, 'owner', undefined, noProgress?.reservationKey))
      .toBe(true)
    expect(await b.peek(next.selectionId, 'owner', at(15))).toBeNull()
  })

  it('rejects repeated, unlisted and oversized selections without leaking the grant', async () => {
    const { a, b, consent } = fixture()
    const { selectionId } = await a.create(consent, start)
    await b.rememberTables(selectionId, 'owner', FIRST, [table(1)], start)
    const requested = { baseId: FIRST, tableId: table(1).id }
    expect(await b.reserveBatch(selectionId, 'owner', [requested, requested], start)).toBeNull()
    expect(await b.reserveBatch(selectionId, 'owner', [
      { baseId: SECOND, tableId: table(1).id },
    ], start)).toBeNull()
    expect(await b.reserveBatch(selectionId, 'owner',
      Array.from({ length: 21 }, () => requested), start)).toBeNull()
    expect((await a.peek(selectionId, 'owner', start))?.reservationKey).toBeUndefined()
  })
})
