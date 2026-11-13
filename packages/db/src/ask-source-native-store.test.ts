import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createPgliteDb } from './index'
import { DrizzleAskSourceNativeStore } from './ask-source-native-store'
import * as s from './schema'

const workspaceId = 'ws_source_native'
const connectionId = 'conn_shopify'
const ownerId = 'owner_native_source'
const scope = { workspaceId, connectionId, resourceKey: 'orders' }
const resource = {
  key: 'orders',
  entityType: 'order',
  path: '/orders',
  responseRoot: 'rows',
  idPath: 'id',
  pagination: { kind: 'offset', offsetParam: 'offset', limitParam: 'limit' },
  pageSize: 25,
}
async function fixture() {
  const pg = await createPgliteDb()
  await pg.db.insert(s.workspaces).values({
    id: workspaceId,
    name: 'Source grant test',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
  })
  await pg.db.insert(s.workspaceMemberships).values({
    id: 'membership_native_rest',
    workspaceId,
    userId: ownerId,
    role: 'owner',
    status: 'active',
  })
  await pg.db.insert(s.connections).values({
    id: connectionId,
    workspaceId,
    kind: 'business',
    position: 0,
    providerKey: 'rest-api',
    providerVersion: '1',
    sourceIdentity: 'rest-api:verified_test_tenant',
    displayName: 'Protected Shopify',
    accountDescriptor: 'private',
    category: 'ecommerce',
    capabilities: { orders: true },
    status: 'healthy',
    config: {
      baseUrl: 'https://api.shopify.com',
      template: 'shopify',
      auth: { kind: 'bearer' },
      resources: [resource],
    },
  })
  const store = new DrizzleAskSourceNativeStore(pg.db as never)
  const at = new Date().toISOString()
  const expiresAt = new Date(Date.parse(at) + 1_800_000).toISOString()
  return { pg, store, at, expiresAt }
}

describe('Tenant- and resource-scoped REST native first-party consent', () => {
  it('gates first-party native reads on active actor owner and workspace', async () => {
    const { pg, store } = await fixture()
    try {
      expect(await store.actorCanRead({ workspaceId, actorId: ownerId })).toBe(true)
      expect(await store.actorCanRead({ workspaceId, actorId: 'other_owner' })).toBe(false)
      expect(
        await store.actorCanRead({
          workspaceId: 'other_workspace',
          actorId: ownerId,
        }),
      ).toBe(false)
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'admin' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      expect(await store.actorCanRead({ workspaceId, actorId: ownerId })).toBe(false)
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'owner' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      await pg.db
        .update(s.workspaces)
        .set({ status: 'suspended' })
        .where(eq(s.workspaces.id, workspaceId))
      expect(await store.actorCanRead({ workspaceId, actorId: ownerId })).toBe(false)
    } finally {
      await pg.close()
    }
  })

  it('never authorizes source fields before an owner grant and audits grant/revoke atomically', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      expect(await store.grantSummary({ ...scope, at })).toBeNull()
      const grant = await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['name', 'amount'],
      })
      expect(grant).toMatchObject({
        ...scope,
        fields: ['name', 'amount'],
        purpose: 'first_party_answer',
      })
      expect(grant.configDigest).toMatch(/^[a-f0-9]{64}$/)
      expect((await store.grantSummary({ ...scope, at }))?.revision).toBe(grant.revision)
      expect(
        await store.grantSummary({
          workspaceId: 'foreign_workspace',
          connectionId,
          resourceKey: 'orders',
          at,
        }),
      ).toBeNull()
      expect(
        await store.grantSummary({
          ...scope,
          resourceKey: 'customers',
          at,
        }),
      ).toBeNull()
      await store.revoke({ ...scope, revokedBy: ownerId, at })
      expect(await store.grantSummary({ ...scope, at })).toBeNull()
      const logs = await pg.db.select().from(s.auditLog)
      expect(logs.map((row) => row.action)).toEqual([
        'ASK_SOURCE_NATIVE_GRANT',
        'ASK_SOURCE_NATIVE_REVOKE',
      ])
      expect(JSON.stringify(logs)).not.toMatch(/PROVIDER_PRIVATE_ACCESS_TOKEN/)
    } finally {
      await pg.close()
    }
  })

  it('audits every successful native page only after locked owner, consent and source recheck', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      const grant = await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['name', 'amount'],
      })
      const request = {
        ...scope,
        actorId: ownerId,
        revision: grant.revision,
        configDigest: grant.configDigest,
        requestedFields: ['name'],
        returnedRows: 1,
      }
      expect(await store.auditRead(request)).toBe(true)
      expect(await store.auditRead({ ...request, returnedRows: 0 })).toBe(true)
      expect(
        await store.auditRead({
          ...request,
          requestedFields: ['client.email'],
        }),
      ).toBe(false)
      expect(
        await store.auditRead({
          ...request,
          actorId: 'foreign_actor',
        }),
      ).toBe(false)
      const reads = (await pg.db.select().from(s.auditLog)).filter(
        (row) => row.action === 'ASK_SOURCE_NATIVE_READ',
      )
      expect(reads).toHaveLength(2)
      expect(reads.map((row) => row.details)).toEqual([
        {
          purpose: 'first_party_answer',
          fieldCount: 1,
          returnedRows: 1,
          resourceScope: 'one_live_rest_page',
        },
        {
          purpose: 'first_party_answer',
          fieldCount: 1,
          returnedRows: 0,
          resourceScope: 'one_live_rest_page',
        },
      ])
      expect(JSON.stringify(reads)).not.toMatch(
        /name|client.email|PROVIDER_PRIVATE_ACCESS_TOKEN|PRIVATE_PERSON/,
      )
      await store.revoke({ ...scope, revokedBy: ownerId, at })
      expect(await store.auditRead(request)).toBe(false)
      expect(
        (await pg.db.select().from(s.auditLog)).filter(
          (row) => row.action === 'ASK_SOURCE_NATIVE_READ',
        ),
      ).toHaveLength(2)
    } finally {
      await pg.close()
    }
  })

  it('rejects mixed-owner reads after the approving owner loses permission', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await pg.db.insert(s.workspaceMemberships).values({
        id: 'membership_second_rest_owner',
        workspaceId,
        userId: 'second_rest_owner',
        role: 'owner',
        status: 'active',
      })
      const grant = await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['name'],
      })
      const request = {
        ...scope,
        actorId: 'second_rest_owner',
        revision: grant.revision,
        configDigest: grant.configDigest,
        requestedFields: ['name'],
        returnedRows: 1,
      }
      expect(
        await store.actorCanRead({
          workspaceId,
          actorId: 'second_rest_owner',
        }),
      ).toBe(true)
      expect(await store.auditRead(request)).toBe(true)
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'admin' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      expect(await store.auditRead(request)).toBe(false)
      expect(
        (await pg.db.select().from(s.auditLog)).filter(
          (row) => row.action === 'ASK_SOURCE_NATIVE_READ',
        ),
      ).toHaveLength(1)
    } finally {
      await pg.close()
    }
  })

  it('refuses to audit a stale revision, changed source, or downgraded owner', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      const first = await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['name', 'amount'],
      })
      const request = {
        ...scope,
        actorId: ownerId,
        requestedFields: ['name'],
        returnedRows: 1,
        revision: first.revision,
        configDigest: first.configDigest,
      }
      const renewed = await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['name'],
      })
      expect(await store.auditRead(request)).toBe(false)
      expect(
        await store.auditRead({
          ...request,
          revision: renewed.revision,
        }),
      ).toBe(true)
      await pg.db
        .update(s.connections)
        .set({
          config: {
            baseUrl: 'https://different-provider.example.com',
            auth: { kind: 'bearer' },
            resources: [resource],
          },
        })
        .where(eq(s.connections.id, connectionId))
      expect(
        await store.auditRead({
          ...request,
          revision: renewed.revision,
        }),
      ).toBe(false)
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'member' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      expect(
        await store.auditRead({
          ...request,
          revision: renewed.revision,
        }),
      ).toBe(false)
      expect(
        (await pg.db.select().from(s.auditLog)).filter(
          (row) => row.action === 'ASK_SOURCE_NATIVE_READ',
        ),
      ).toHaveLength(1)
    } finally {
      await pg.close()
    }
  })

  it('denies grants if the actor lost owner status or resource uses a POST action', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'member' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      await expect(
        store.grant({
          ...scope,
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
          fields: ['name'],
        }),
      ).rejects.toThrow('ASK_SOURCE_NATIVE_OWNER_DENIED')
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'owner' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      await pg.db
        .update(s.connections)
        .set({
          config: {
            baseUrl: 'https://api.shopify.com',
            resources: [{ ...resource, method: 'POST' }],
          },
        })
        .where(eq(s.connections.id, connectionId))
      await expect(
        store.grant({
          ...scope,
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
          fields: ['name'],
        }),
      ).rejects.toThrow('ASK_SOURCE_NATIVE_RESOURCE_UNAVAILABLE')
    } finally {
      await pg.close()
    }
  })

  it('immediately invalidates permissions on config change, disconnect and owner downgrade', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['name'],
      })
      expect(await store.grantSummary({ ...scope, at })).not.toBeNull()
      await pg.db
        .update(s.connections)
        .set({
          config: {
            baseUrl: 'https://other-account.example.com',
            auth: { kind: 'bearer' },
            resources: [resource],
          },
        })
        .where(eq(s.connections.id, connectionId))
      expect(await store.grantSummary({ ...scope, at })).toBeNull()
      await pg.db
        .update(s.connections)
        .set({
          config: {
            baseUrl: 'https://api.shopify.com',
            template: 'shopify',
            auth: { kind: 'bearer' },
            resources: [resource],
          },
        })
        .where(eq(s.connections.id, connectionId))
      expect(await store.grantSummary({ ...scope, at })).not.toBeNull()
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'admin' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      expect(await store.grantSummary({ ...scope, at })).toBeNull()
      await pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'owner' })
        .where(eq(s.workspaceMemberships.userId, ownerId))
      await pg.db
        .update(s.connections)
        .set({ status: 'disconnected' })
        .where(eq(s.connections.id, connectionId))
      expect(await store.grantSummary({ ...scope, at })).toBeNull()
    } finally {
      await pg.close()
    }
  })

  it('invalidates legacy-identity field grants when credentials rotate', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await pg.db
        .update(s.connections)
        .set({ sourceIdentity: null })
        .where(eq(s.connections.id, connectionId))
      await expect(
        store.grant({
          ...scope,
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
          fields: ['name'],
        }),
      ).rejects.toThrow('ASK_SOURCE_NATIVE_ACCOUNT_NOT_VERIFIED')
      await pg.db.insert(s.connectorCredentials).values({
        connectionId,
        workspaceId,
        providerKey: 'rest-api',
        keyVersion: 1,
        iv: 'iv_ciphertext_only',
        authTag: 'tag_ciphertext_only',
        ciphertext: 'vault_ciphertext_only',
        createdAt: at,
        rotatedAt: null,
      })
      await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['name'],
      })
      expect(await store.grantSummary({ ...scope, at })).not.toBeNull()
      const rotated = new Date(Date.parse(at) + 1_000).toISOString()
      await pg.db
        .update(s.connectorCredentials)
        .set({ rotatedAt: rotated })
        .where(eq(s.connectorCredentials.connectionId, connectionId))
      expect(await store.grantSummary({ ...scope, at: rotated })).toBeNull()
    } finally {
      await pg.close()
    }
  })

  it('revision-CAS compensation never revokes a newer valid consent', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      const first = await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['amount', 'name'],
      })
      const second = await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: new Date(Date.parse(at) + 100).toISOString(),
        expiresAt,
        fields: ['amount'],
      })
      expect(second.revision).not.toBe(first.revision)
      expect(
        await store.invalidateRevision({
          ...scope,
          revision: first.revision,
          at,
        }),
      ).toBe(false)
      expect((await store.grantSummary({ ...scope, at }))?.fields).toEqual(['amount'])
      expect(
        await store.invalidateRevision({
          ...scope,
          revision: second.revision,
          at,
        }),
      ).toBe(true)
      expect(await store.grantSummary({ ...scope, at })).toBeNull()
    } finally {
      await pg.close()
    }
  })

  it('never gives permission for expired grants or arbitrary sensitive keys', async () => {
    const { pg, store, at, expiresAt } = await fixture()
    try {
      await expect(
        store.grant({
          ...scope,
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
          fields: ['accessToken'],
        }),
      ).rejects.toThrow()
      await expect(
        store.grant({
          ...scope,
          approvedBy: ownerId,
          approvedAt: at,
          expiresAt,
          fields: ['email'],
        }),
      ).rejects.toThrow()
      await store.grant({
        ...scope,
        approvedBy: ownerId,
        approvedAt: at,
        expiresAt,
        fields: ['amount'],
      })
      const expired = new Date(Date.parse(expiresAt) + 1).toISOString()
      expect(await store.grantSummary({ ...scope, at: expired })).toBeNull()
    } finally {
      await pg.close()
    }
  })
})
