import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { CredentialVault } from '@aera/integration-runtime'
import { airtablePendingSelections, createPgliteDb, DrizzleTenantStore, users } from '@aera/db'
import { DurableAirtableSelections } from './airtable-durable-selections'

describe('Airtable encrypted selection migration 0087 (PGlite Drizzle parity)', () => {
  let pg: Awaited<ReturnType<typeof createPgliteDb>>
  let first: DurableAirtableSelections
  let second: DurableAirtableSelections
  const now = new Date('2026-11-10T12:00:00.000Z')
  const base = 'app11111111111111'
  const table = {
    id: 'tbl11111111111111', name: 'Private dataset',
    fields: [{ id: 'fld11111111111111', name: 'Name', type: 'singleLineText' }],
    primaryFieldId: 'fld11111111111111',
  }

  beforeAll(async () => {
    pg = await createPgliteDb()
    const store = new DrizzleTenantStore(pg.db)
    await pg.db.insert(users).values({
      id: 'owner_qa_0087',
      email: 'owner-qa-0087@aera.invalid',
      displayName: 'QA Owner',
    })
    await store.createWorkspace({
      id: 'ws_qa_0087',
      name: 'QA workspace',
      baseCurrency: 'RUB',
      timezone: 'UTC',
      locale: 'ru-RU',
      isDemo: false,
      entitlements: MVP_ENTITLEMENTS,
    })
    const key = Buffer.alloc(32, 49).toString('base64')
    first = new DurableAirtableSelections(
      new DrizzleTenantStore(pg.db),
      new CredentialVault({ keyBase64: key }),
    )
    second = new DurableAirtableSelections(
      new DrizzleTenantStore(pg.db),
      new CredentialVault({ keyBase64: key }),
    )
  }, 60_000)

  afterAll(async () => {
    await pg?.close()
  })

  it('persists encrypted grant and tables, readable through a second store instance', async () => {
    const created = await first.create({
      workspaceId: 'ws_qa_0087',
      userId: 'owner_qa_0087',
      credentials: { access_token: 'DB-secret-access', refresh_token: 'DB-secret-refresh' },
      grantedScopes: ['data.records:read'],
      bases: [{ id: base, name: 'Private base' }],
    }, now)
    const hash = createHash('sha256').update(created.selectionId).digest('hex')
    const [stored] = await pg.db.select().from(airtablePendingSelections)
    expect(stored?.selectionHash).toBe(hash)
    expect(JSON.stringify(stored)).not.toContain('DB-secret-access')
    expect(JSON.stringify(stored)).not.toContain('DB-secret-refresh')
    expect(JSON.stringify(stored)).not.toContain('Private base')
    expect(await second.peek(created.selectionId, 'stranger', now)).toBeNull()

    expect(await second.rememberTables(
      created.selectionId, 'owner_qa_0087', base, [table], now,
    )).toBe(true)
    const selected = [{ baseId: base, tableId: table.id }]
    const [a, b] = await Promise.all([
      first.reserveBatch(created.selectionId, 'owner_qa_0087', selected, now),
      second.reserveBatch(created.selectionId, 'owner_qa_0087', selected, now),
    ])
    expect([a, b].filter(Boolean)).toHaveLength(1)
    const grant = a ?? b
    expect(grant?.credentials).toHaveProperty('refresh_token', 'DB-secret-refresh')
    expect(grant?.sharedOauthGrantId).toMatch(/^ag_/)
    expect(await first.release(
      created.selectionId, 'owner_qa_0087', now, grant?.reservationKey,
    )).toBe(true)
    const onOtherInstance = await second.reserveBatch(
      created.selectionId, 'owner_qa_0087', selected, now,
    )
    expect(onOtherInstance?.sharedOauthGrantId).toBe(grant?.sharedOauthGrantId)
    expect(await second.commit(
      created.selectionId, 'owner_qa_0087', onOtherInstance?.reservationKey,
    )).toBe(true)
    expect(await first.peek(created.selectionId, 'owner_qa_0087', now)).toBeNull()
    expect(await pg.db.select().from(airtablePendingSelections)).toHaveLength(0)
  }, 60_000)

  it('does not prune an expired consent while a live fenced operation is finishing', async () => {
    const baseGrant = {
      workspaceId: 'ws_qa_0087',
      userId: 'owner_qa_0087',
      credentials: { accessToken: 'unpublished-test-token' },
      grantedScopes: ['data.records:read'],
      bases: [{ id: base, name: 'Test base' }],
    }
    const after = (minutes: number) => new Date(now.getTime() + minutes * 60_000)
    const started = await first.create(baseGrant, now)
    expect(await first.rememberTables(
      started.selectionId, 'owner_qa_0087', base, [table], after(8),
    )).toBe(true)
    const selection = [{ baseId: base, tableId: table.id }]
    const active = await first.reserveBatch(
      started.selectionId, 'owner_qa_0087', selection, after(9),
    )
    expect(active?.reservationKey).toBeDefined()
    // Expired at minute 10, but active until minute 14: a second callback
    // at minute 11 must preserve the in-flight encrypted selection.
    await second.create(baseGrant, after(11))
    expect(await first.release(
      started.selectionId, 'owner_qa_0087', after(11), active?.reservationKey,
    )).toBe(true)
    const recovered = await second.peek(started.selectionId, 'owner_qa_0087', after(11))
    expect(recovered?.sharedOauthGrantId).toBe(active?.sharedOauthGrantId)
    expect(recovered?.expiresAt).toBe(after(21).getTime())
    const final = await second.reserveBatch(
      started.selectionId, 'owner_qa_0087', selection, after(11),
    )
    expect(await second.commit(
      started.selectionId, 'owner_qa_0087', final?.reservationKey,
    )).toBe(true)
  }, 60_000)
})
