import { describe, expect, it, vi } from 'vitest'
import {
  validAskMoyskladNativeFields,
  DrizzleAskMoyskladNativeStore,
} from './ask-moysklad-native-store'
import { DrizzleMoyskladReadStore, MoyskladReadCipher } from './moysklad-read-store'
import { createPgliteDb } from './index'
import * as s from './schema'
import { eq } from 'drizzle-orm'

const ws = 'ws_native_ask'
const conn = 'conn_native_ask'
const owner = 'owner_native_ask'
const documentId = '11111111-1111-4111-8111-111111111111'
const providerId = '22222222-2222-4222-8222-222222222222'
const assortment = '33333333-3333-4333-8333-333333333333'
const identity = { workspaceId: ws, connectionId: conn, collection: 'retaildemand' }

async function fixture() {
  const pg = await createPgliteDb()
  await pg.db.insert(s.workspaces).values({
    id: ws,
    name: 'Native archive sandbox',
    baseCurrency: 'RUB',
    timezone: 'Europe/Moscow',
    locale: 'ru',
  })
  await pg.db.insert(s.workspaceMemberships).values({
    id: 'member_native_ask',
    workspaceId: ws,
    userId: owner,
    role: 'owner',
    status: 'active',
  })
  await pg.db.insert(s.connections).values({
    id: conn,
    workspaceId: ws,
    kind: 'business',
    position: 0,
    providerKey: 'rest-api',
    providerVersion: '1',
    displayName: 'Sensitive native source',
    accountDescriptor: 'private',
    category: 'erp',
    capabilities: { orders: true },
    config: {
      template: 'moysklad',
      baseUrl: 'https://api.moysklad.ru/api/remap/1.2',
    },
    status: 'healthy',
  })
  const cipher = new MoyskladReadCipher(Buffer.alloc(32, 17).toString('base64'))
  const archive = new DrizzleMoyskladReadStore(pg.db as never, cipher)
  const ask = new DrizzleAskMoyskladNativeStore(pg.db as never, cipher)
  const at = new Date().toISOString()
  const expiry = new Date(Date.parse(at) + 50 * 60_000).toISOString()
  const askExpiry = new Date(Date.parse(at) + 30 * 60_000).toISOString()
  const storageCollection = 'positions:retaildemand:' + documentId
  const record = {
    id: providerId,
    quantity: 2.5,
    price: 25000,
    discount: 3,
    vat: 20,
    name: 'PRIVATЕ_CUSTOMER_LABEL',
    description: 'PRIVATE_CONTRACT',
    assortment: {
      meta: {
        href: 'https://api.moysklad.ru/api/remap/1.2/entity/product/' + assortment,
      },
    },
    owner: { email: 'PRIVATE_CLIENT_EMAIL@example.test' },
    meta: { href: 'https://api.moysklad.ru/private/SECRET' },
    credentials: { accessToken: 'PRIVATE_TOKEN' },
  }
  const writePosition = async () => {
    const encrypted = cipher.seal(
      {
        workspaceId: ws,
        connectionId: conn,
        collection: storageCollection,
        providerId,
      },
      record,
    )
    await pg.db.insert(s.moyskladReadObjects).values({
      workspaceId: ws,
      connectionId: conn,
      collection: storageCollection,
      providerId,
      seenAt: at,
      ...encrypted,
    })
  }
  return {
    pg,
    archive,
    ask,
    at,
    expiry,
    askExpiry,
    writePosition,
    storageCollection,
  }
}

describe('ASK owner-consented MoySklad provider-native first-party reads', () => {
  it('never decrypts or grants without a separate active encrypted archive consent', async () => {
    const f = await fixture()
    try {
      await expect(
        f.ask.grant({
          ...identity,
          approvedBy: owner,
          approvedAt: f.at,
          expiresAt: f.askExpiry,
          fields: ['quantity', 'price'],
        }),
      ).rejects.toThrow('ASK_NATIVE_ARCHIVE_CONSENT_REQUIRED')
      expect(
        await f.ask.inspect({
          ...identity,
          actorId: owner,
          providerId,
          documentId,
          fields: ['quantity'],
          at: f.at,
        }),
      ).toBeNull()
    } finally {
      await f.pg.close()
    }
  })

  it('reads ONLY approved, bounded scalar values from encrypted nested positions', async () => {
    const f = await fixture()
    try {
      await f.archive.grant({
        workspaceId: ws,
        connectionId: conn,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.expiry,
        collections: ['retaildemand'],
      })
      await f.writePosition()
      const grant = await f.ask.grant({
        ...identity,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.askExpiry,
        fields: ['quantity', 'price', 'assortmentId'],
      })
      expect(grant).toMatchObject({
        collection: 'retaildemand',
        purpose: 'first_party_answer',
        fields: ['quantity', 'price', 'assortmentId'],
      })
      const read = await f.ask.inspect({
        ...identity,
        actorId: owner,
        providerId,
        documentId,
        fields: ['quantity', 'price', 'assortmentId'],
        at: f.at,
      })
      expect(read).toMatchObject({
        connectionId: conn,
        documentId,
        providerId,
        fields: { quantity: 2.5, price: 25000, assortmentId: assortment },
        providerPermissionsVerified: false,
        providerSnapshotComplete: false,
        modelDisclosureAllowed: false,
        outputLimitedToFirstPartyOwner: true,
      })
      expect(JSON.stringify(read)).not.toMatch(/PRIVATE|SECRET|meta|owner|credentials|accessToken/)
      const audited = await f.pg.db
        .select({
          action: s.auditLog.action,
          details: s.auditLog.details,
        })
        .from(s.auditLog)
        .where(eq(s.auditLog.action, 'ASK_NATIVE_FIELD_READ'))
      expect(audited).toHaveLength(1)
      expect(audited[0]?.details).toEqual({
        purpose: 'first_party_answer',
        fieldCount: 3,
        positions: true,
      })
      expect(JSON.stringify(audited)).not.toMatch(
        /PRIVATE|SECRET|quantity|price|assortmentId|accessToken/,
      )
      expect(
        await f.ask.inspect({
          ...identity,
          actorId: owner,
          providerId,
          documentId,
          fields: ['description'],
          at: f.at,
        }),
      ).toBeNull()
      expect(
        await f.ask.inspect({
          ...identity,
          actorId: 'member_not_owner',
          providerId,
          documentId,
          fields: ['quantity'],
          at: f.at,
        }),
      ).toBeNull()
      expect(
        await f.ask.inspect({
          ...identity,
          workspaceId: 'other_tenant',
          actorId: owner,
          providerId,
          documentId,
          fields: ['quantity'],
          at: f.at,
        }),
      ).toBeNull()
    } finally {
      await f.pg.close()
    }
  })

  it('invalidates native fields on archive renewal or revocation, including old ciphertext', async () => {
    const f = await fixture()
    try {
      await f.archive.grant({
        workspaceId: ws,
        connectionId: conn,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.expiry,
        collections: ['retaildemand'],
      })
      await f.writePosition()
      await f.ask.grant({
        ...identity,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.askExpiry,
        fields: ['quantity'],
      })
      expect(
        await f.ask.inspect({
          ...identity,
          actorId: owner,
          providerId,
          documentId,
          fields: ['quantity'],
          at: f.at,
        }),
      ).not.toBeNull()
      const nextAt = new Date(Date.parse(f.at) + 1000).toISOString()
      await f.archive.grant({
        workspaceId: ws,
        connectionId: conn,
        approvedBy: owner,
        approvedAt: nextAt,
        expiresAt: f.expiry,
        collections: ['retaildemand'],
      })
      expect(await f.ask.grantSummary({ ...identity, at: nextAt })).toBeNull()
      expect(
        await f.ask.inspect({
          ...identity,
          actorId: owner,
          providerId,
          documentId,
          fields: ['quantity'],
          at: nextAt,
        }),
      ).toBeNull()
      const [count] = await f.pg.db.select().from(s.moyskladReadObjects)
      expect(count).toBeUndefined()
    } finally {
      await f.pg.close()
    }
  })

  it('consent changes, expiry and owner downgrade fail closed with no inherited permission', async () => {
    const f = await fixture()
    try {
      await f.archive.grant({
        workspaceId: ws,
        connectionId: conn,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.expiry,
        collections: ['retaildemand'],
      })
      const first = await f.ask.grant({
        ...identity,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.askExpiry,
        fields: ['quantity', 'price'],
      })
      const newer = await f.ask.grant({
        ...identity,
        approvedBy: owner,
        approvedAt: new Date(Date.parse(f.at) + 100).toISOString(),
        expiresAt: f.askExpiry,
        fields: ['quantity'],
      })
      expect(
        await f.ask.invalidateRevision({
          ...identity,
          revision: first.revision,
          at: f.at,
        }),
      ).toBe(false)
      expect((await f.ask.grantSummary({ ...identity, at: f.at }))?.revision).toBe(newer.revision)
      expect(
        await f.ask.grantSummary({
          ...identity,
          at: new Date(Date.parse(f.askExpiry) + 1).toISOString(),
        }),
      ).toBeNull()
      await f.pg.db
        .update(s.workspaceMemberships)
        .set({ role: 'member' })
        .where(eq(s.workspaceMemberships.userId, owner))
      expect(await f.ask.grantSummary({ ...identity, at: f.at })).toBeNull()
      await expect(
        f.ask.revoke({
          ...identity,
          revokedBy: owner,
          at: f.at,
        }),
      ).rejects.toThrow('ASK_NATIVE_OWNER_PERMISSION_DENIED')
    } finally {
      await f.pg.close()
    }
  })

  it('does not expose a row when consent is revoked during decrypt/readback', async () => {
    const f = await fixture()
    try {
      await f.archive.grant({
        workspaceId: ws,
        connectionId: conn,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.expiry,
        collections: ['retaildemand'],
      })
      await f.writePosition()
      await f.ask.grant({
        ...identity,
        approvedBy: owner,
        approvedAt: f.at,
        expiresAt: f.askExpiry,
        fields: ['quantity'],
      })
      const original = f.ask.grantSummary.bind(f.ask)
      let calls = 0
      const spy = vi.spyOn(f.ask, 'grantSummary').mockImplementation(async (...args) => {
        calls++
        if (calls === 2) await f.ask.revoke({ ...identity, revokedBy: owner, at: f.at })
        return original(...args)
      })
      try {
        expect(
          await f.ask.inspect({
            ...identity,
            actorId: owner,
            providerId,
            documentId,
            fields: ['quantity'],
            at: f.at,
          }),
        ).toBeNull()
      } finally {
        spy.mockRestore()
      }
    } finally {
      await f.pg.close()
    }
  })

  it('rejects field/path injection and unbounded native requests', () => {
    expect(validAskMoyskladNativeFields(['price', 'quantity'])).toBe(true)
    expect(validAskMoyskladNativeFields(['meta'])).toBe(false)
    expect(validAskMoyskladNativeFields(['credentials'])).toBe(false)
    expect(validAskMoyskladNativeFields(['account.email'])).toBe(false)
    expect(validAskMoyskladNativeFields(['price', 'price'])).toBe(false)
    expect(validAskMoyskladNativeFields([])).toBe(false)
    expect(validAskMoyskladNativeFields(Array(25).fill('price'))).toBe(false)
  })
})
