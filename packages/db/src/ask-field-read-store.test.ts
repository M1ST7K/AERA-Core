import { describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createPgliteDb } from './index'
import * as s from './schema'
import { DrizzleAskFieldReadStore } from './ask-field-read-store'

const workspaceId = 'ws_consent'
const connectionId = 'conn_consent'
const ownerId = 'owner_ask'
const canonicalType = 'payment' as const
const identity = { workspaceId, connectionId, canonicalType }

async function fixture() {
  const pg = await createPgliteDb()
  await pg.db.insert(s.workspaces).values({
    id: workspaceId,
    name: 'Ask grant test',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
  })
  await pg.db.insert(s.workspaceMemberships).values({
    id: 'mem_owner_ask',
    workspaceId,
    userId: ownerId,
    role: 'owner',
    status: 'active',
  })
  await pg.db.insert(s.connections).values({
    id: connectionId,
    workspaceId,
    kind: 'business',
    position: 1,
    providerKey: 'rest-api',
    providerVersion: '1',
    displayName: 'Confidential provider account',
    accountDescriptor: 'Private',
    category: 'crm',
    capabilities: { payments: true, customers: false },
    status: 'healthy',
  })
  await pg.db.insert(s.canonicalRecords).values([
    {
      id: 'rec_allowed',
      workspaceId,
      connectionId,
      canonicalType: 'payment',
      providerEntityType: 'paymentin',
      providerEntityId: 'PRIVATE_NATIVE_ID',
      amountMinor: 12500,
      amountCurrency: 'RUB',
      paymentDirection: 'incoming',
      paymentConfirmed: true,
      attributes: {
        displayLabel: 'PRIVATE CLIENT NAME',
        campaignName: 'SHOULD_NEVER_ESCAPE',
        referrer: 'PRIVATE_TOKEN',
      },
      occurredAt: '2026-11-08T09:00:00.000Z',
      updatedAt: '2026-11-08T09:00:00.000Z',
      provider: 'rest-api',
      connectorVersion: '1',
    },
    {
      id: 'rec_deleted',
      workspaceId,
      connectionId,
      canonicalType: 'payment',
      providerEntityType: 'paymentin',
      providerEntityId: 'PRIVATE_DELETED_ID',
      amountMinor: 9500,
      amountCurrency: 'RUB',
      deleted: true,
      occurredAt: '2026-11-08T09:00:00.000Z',
      updatedAt: '2026-11-08T09:00:00.000Z',
      provider: 'rest-api',
      connectorVersion: '1',
    },
  ])
  const store = new DrizzleAskFieldReadStore(pg.db as never)
  const at = new Date().toISOString()
  const expiresAt = new Date(Date.parse(at) + 60 * 60_000).toISOString()
  return { pg, store, at, expiresAt }
}

describe('ASK first-party field consent persistence', () => {
  it('uses owner-only, expiry-bound field grants and returns only requested stored fields', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      expect(await store.grantSummary({ ...identity, at })).toBeNull()
      const grant = await store.grant({
        ...identity,
        fields: ['amount', 'displayLabel', 'direction'],
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
      })
      expect(grant).toMatchObject({
        ...identity,
        purpose: 'first_party_answer',
        fields: ['amount', 'displayLabel', 'direction'],
        expiresAt,
      })
      expect(grant.revision).toMatch(/^[0-9a-f-]{36}$/i)
      const auditRows = await pg.db.select().from(s.auditLog)
      expect(auditRows).toEqual([
        expect.objectContaining({
          workspaceId,
          actorId: ownerId,
          action: 'ASK_FIELD_GRANT',
          targetType: 'ask_field_consent',
        }),
      ])
      expect(JSON.stringify(auditRows)).not.toMatch(/PRIVATE CLIENT|PRIVATE_NATIVE/)
      const result = await store.inspect({
        ...identity,
        actorId: ownerId,
        recordId: 'rec_allowed',
        requestedFields: ['amount', 'direction'],
        at,
      })
      expect(result).toMatchObject({
        recordId: 'rec_allowed',
        fields: {
          amount: { amountMinor: 12500, currency: 'RUB' },
          direction: 'incoming',
        },
        providerTokenPermissionsVerified: false,
        sourceCompletenessVerified: false,
        modelDisclosureAllowed: false,
      })
      expect(Object.keys(result!.fields)).toEqual(['amount', 'direction'])
      expect(JSON.stringify(result)).not.toMatch(
        /PRIVATE|SHOULD_NEVER_ESCAPE|referrer|campaignName|nativeStatus/,
      )
      expect(
        await store.inspect({
          ...identity,
          actorId: ownerId,
          recordId: 'rec_allowed',
          requestedFields: ['confirmed'],
          at,
        }),
      ).toBeNull()
      expect(
        await store.inspect({
          ...identity,
          actorId: ownerId,
          recordId: 'rec_deleted',
          requestedFields: ['amount'],
          at,
        }),
      ).toBeNull()
      expect(
        await store.inspect({
          ...identity,
          actorId: ownerId,
          recordId: 'somebody_elses_record',
          requestedFields: ['amount'],
          at,
        }),
      ).toBeNull()
      const label = await store.inspect({
        ...identity,
        actorId: ownerId,
        recordId: 'rec_allowed',
        requestedFields: ['displayLabel'],
        at,
      })
      expect(label?.fields.displayLabel).toBe('PRIVATE CLIENT NAME')
      expect(label?.modelDisclosureAllowed).toBe(false)
      const fieldAudits = await pg.db
        .select({
          actorId: s.auditLog.actorId,
          action: s.auditLog.action,
          targetId: s.auditLog.targetId,
          details: s.auditLog.details,
        })
        .from(s.auditLog)
        .where(eq(s.auditLog.action, 'ASK_FIELD_READ'))
      expect(fieldAudits).toHaveLength(2)
      expect(
        fieldAudits.every(
          (entry) =>
            entry.actorId === ownerId &&
            entry.action === 'ASK_FIELD_READ' &&
            entry.targetId === connectionId + ':payment',
        ),
      ).toBe(true)
      expect(
        fieldAudits
          .map(
            (entry) =>
              (
                entry.details as {
                  fieldCount: number
                  recordScope: string
                  purpose: string
                }
              ).fieldCount,
          )
          .sort(),
      ).toEqual([1, 2])
      expect(
        fieldAudits.every((entry) => {
          const details = entry.details as Record<string, unknown>
          return (
            details['purpose'] === 'first_party_answer' &&
            details['recordScope'] === 'one_canonical_record'
          )
        }),
      ).toBe(true)
      expect(JSON.stringify(fieldAudits)).not.toMatch(
        /PRIVATE|12500|displayLabel|direction|rec_allowed|currency|amountMinor|accessToken/,
      )
    } finally {
      await pg.close()
    }
  })

  it('denies fields outside entity allowlist and refuses unverified provider capability', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await expect(
        store.grant({
          ...identity,
          fields: ['campaignName'] as never,
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
        }),
      ).rejects.toThrow()
      await expect(
        store.grant({
          ...identity,
          canonicalType: 'customer',
          fields: ['displayLabel'],
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
        }),
      ).rejects.toThrow('connection scope not supported')
      await expect(
        store.grant({
          ...identity,
          fields: ['amount', 'amount'],
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
        }),
      ).rejects.toThrow()
    } finally {
      await pg.close()
    }
  })

  it('checks current membership in the same transaction before creating an owner grant', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'member' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      await expect(
        store.grant({
          ...identity,
          fields: ['amount'],
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
        }),
      ).rejects.toThrow('ASK_FIELD_OWNER_PERMISSION_DENIED')
      expect(await store.grantSummary({ ...identity, at })).toBeNull()
      await expect(
        store.revoke({
          ...identity,
          revokedBy: ownerId,
          at,
        }),
      ).rejects.toThrow('ASK_FIELD_OWNER_PERMISSION_DENIED')
      // An old valid grant must also stop exposing data when the actor loses
      // ownership; no HTTP role claim can bypass the persistent membership.
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'owner' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      await store.grant({
        ...identity,
        fields: ['amount'],
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
      })
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'member' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      expect(
        await store.inspect({
          ...identity,
          actorId: ownerId,
          recordId: 'rec_allowed',
          requestedFields: ['amount'],
          at,
        }),
      ).toBeNull()
    } finally {
      await pg.close()
    }
  })

  it('automatically rejects a live consent after owner downgrade or provider disconnection', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await store.grant({
        ...identity,
        fields: ['amount'],
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
      })
      expect(await store.grantSummary({ ...identity, at })).not.toBeNull()
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'member' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      expect(await store.grantSummary({ ...identity, at })).toBeNull()
      expect(
        await store.inspect({
          ...identity,
          actorId: ownerId,
          recordId: 'rec_allowed',
          requestedFields: ['amount'],
          at,
        }),
      ).toBeNull()
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'owner' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      expect(await store.grantSummary({ ...identity, at })).not.toBeNull()
      await pg.db
        .update(s.connections)
        .set({ status: 'disconnected' })
        .where(eq(s.connections.id, connectionId))
      expect(await store.grantSummary({ ...identity, at })).toBeNull()
      expect(
        await store.inspect({
          ...identity,
          actorId: ownerId,
          recordId: 'rec_allowed',
          requestedFields: ['amount'],
          at,
        }),
      ).toBeNull()
    } finally {
      await pg.close()
    }
  })

  it('re-consent rotates revision, CAS compensation cannot revoke a newer grant', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      const first = await store.grant({
        ...identity,
        fields: ['amount', 'displayLabel'],
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
      })
      const second = await store.grant({
        ...identity,
        fields: ['amount'],
        approvedBy: ownerId,
        approvedAt: new Date(Date.parse(at) + 100).toISOString(),
        expiresAt,
      })
      expect(second.revision).not.toBe(first.revision)
      expect(
        await store.invalidateRevision({
          ...identity,
          revision: first.revision,
          at,
        }),
      ).toBe(false)
      expect((await store.grantSummary({ ...identity, at }))?.fields).toEqual(['amount'])
      expect(
        await store.invalidateRevision({
          ...identity,
          revision: second.revision,
          at,
        }),
      ).toBe(true)
      expect(await store.grantSummary({ ...identity, at })).toBeNull()
      const actions = (await pg.db.select({ action: s.auditLog.action }).from(s.auditLog)).map(
        (row) => row.action,
      )
      expect(actions).toContain('ASK_FIELD_GRANT_INVALIDATED')
    } finally {
      await pg.close()
    }
  })

  it('suppresses a projected field if its record was deleted before final audited read', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await store.grant({
        ...identity,
        fields: ['amount'],
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
      })
      const original = store.grantSummary.bind(store)
      let calls = 0
      const spy = vi.spyOn(store, 'grantSummary').mockImplementation(async (input) => {
        calls++
        if (calls === 2) {
          await pg.db
            .update(s.canonicalRecords)
            .set({ deleted: true })
            .where(eq(s.canonicalRecords.id, 'rec_allowed'))
        }
        return original(input)
      })
      try {
        expect(
          await store.inspect({
            ...identity,
            actorId: ownerId,
            recordId: 'rec_allowed',
            requestedFields: ['amount'],
            at,
          }),
        ).toBeNull()
      } finally {
        spy.mockRestore()
      }
      const audits = await pg.db
        .select({ action: s.auditLog.action })
        .from(s.auditLog)
        .where(eq(s.auditLog.action, 'ASK_FIELD_READ'))
      expect(audits).toEqual([])
    } finally {
      await pg.close()
    }
  })

  it('never returns stale monetary fields when the source record changes mid-read', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await store.grant({
        ...identity,
        fields: ['amount'],
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
      })
      const original = store.grantSummary.bind(store)
      let calls = 0
      const spy = vi.spyOn(store, 'grantSummary').mockImplementation(async (args) => {
        calls++
        if (calls === 2) {
          await pg.db
            .update(s.canonicalRecords)
            .set({
              amountMinor: 999999,
              updatedAt: '2026-11-08T10:00:00.000Z',
            })
            .where(eq(s.canonicalRecords.id, 'rec_allowed'))
        }
        return original(args)
      })
      try {
        expect(
          await store.inspect({
            ...identity,
            actorId: ownerId,
            recordId: 'rec_allowed',
            requestedFields: ['amount'],
            at,
          }),
        ).toBeNull()
      } finally {
        spy.mockRestore()
      }
      const audits = await pg.db
        .select({ action: s.auditLog.action })
        .from(s.auditLog)
        .where(eq(s.auditLog.action, 'ASK_FIELD_READ'))
      expect(audits).toEqual([])
    } finally {
      await pg.close()
    }
  })

  it('revokes first-party fields without deleting canonical records and denies expired grants', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await store.grant({
        ...identity,
        fields: ['amount'],
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
      })
      expect(
        await store.grantSummary({
          ...identity,
          at: new Date(Date.parse(expiresAt) + 10).toISOString(),
        }),
      ).toBeNull()
      await store.revoke({ ...identity, at, revokedBy: ownerId })
      const actions = (await pg.db.select({ action: s.auditLog.action }).from(s.auditLog)).map(
        (row) => row.action,
      )
      expect(actions).toContain('ASK_FIELD_GRANT')
      expect(actions).toContain('ASK_FIELD_REVOKE')
      expect(
        await store.inspect({
          ...identity,
          actorId: ownerId,
          recordId: 'rec_allowed',
          requestedFields: ['amount'],
          at,
        }),
      ).toBeNull()
      const [record] = await pg.db
        .select({ id: s.canonicalRecords.id })
        .from(s.canonicalRecords)
        .where(eq(s.canonicalRecords.id, 'rec_allowed'))
      expect(record?.id).toBe('rec_allowed')
      const readAudits = await pg.db
        .select({ action: s.auditLog.action })
        .from(s.auditLog)
        .where(eq(s.auditLog.action, 'ASK_FIELD_READ'))
      expect(readAudits).toEqual([])
    } finally {
      await pg.close()
    }
  })
})
