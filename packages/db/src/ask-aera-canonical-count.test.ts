import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import { DrizzleTenantStore } from './store'
import * as s from './schema'

const from = '2026-11-01T00:00:00.000Z'
const to = '2026-11-10T00:00:00.000Z'

describe('PostgreSQL-backed count-only Ask data plane', () => {
  it('filters by tenant, source, canonical type and time in SQL; returns no sensitive fields', async () => {
    const pg = await createPgliteDb()
    try {
      for (const id of ['ws_one', 'ws_foreign']) {
        await pg.db.insert(s.workspaces).values({
          id, name: id, baseCurrency: 'RUB',
          timezone: 'Europe/Moscow', locale: 'ru',
        })
      }
      await pg.db.insert(s.connections).values([
        { id: 'conn_one', workspaceId: 'ws_one', kind: 'business',
          position: 0, providerKey: 'rest-api', providerVersion: '1',
          displayName: 'Private provider', accountDescriptor: 'private',
          category: 'crm', capabilities: {}, status: 'healthy' },
        { id: 'conn_foreign', workspaceId: 'ws_foreign', kind: 'business',
          position: 0, providerKey: 'rest-api', providerVersion: '1',
          displayName: 'Foreign provider', accountDescriptor: 'private',
          category: 'crm', capabilities: {}, status: 'healthy' },
      ])
      const base = {
        updatedAt: '2026-11-05T10:00:00.000Z',
        provider: 'rest-api', connectorVersion: '1',
        attributes: { displayLabel: 'PRIVATE CUSTOMER SECRET' },
      }
      await pg.db.insert(s.canonicalRecords).values([
        { ...base, id: 'record_1', workspaceId: 'ws_one',
          connectionId: 'conn_one', canonicalType: 'order',
          providerEntityType: 'orders', providerEntityId: 'doc_1',
          state: 'completed', occurredAt: '2026-11-05T10:00:00.000Z' },
        { ...base, id: 'record_2', workspaceId: 'ws_one',
          connectionId: 'conn_one', canonicalType: 'order',
          providerEntityType: 'orders', providerEntityId: 'doc_2',
          state: 'completed', occurredAt: '2026-11-06T10:00:00.000Z',
          expectedValueMinor: 50000, expectedValueCurrency: 'RUB' },
        { ...base, id: 'record_3', workspaceId: 'ws_one',
          connectionId: 'conn_one', canonicalType: 'payment',
          providerEntityType: 'payments', providerEntityId: 'pay_1',
          state: null, occurredAt: '2026-11-05T10:00:00.000Z',
          amountMinor: 15500, amountCurrency: 'RUB',
          paymentDirection: 'incoming', paymentConfirmed: true },
        { ...base, id: 'record_old', workspaceId: 'ws_one',
          connectionId: 'conn_one', canonicalType: 'order',
          providerEntityType: 'orders', providerEntityId: 'old',
          occurredAt: '2026-09-01T10:00:00.000Z' },
        { ...base, id: 'record_deleted', workspaceId: 'ws_one',
          connectionId: 'conn_one', canonicalType: 'order',
          providerEntityType: 'orders', providerEntityId: 'deleted',
          deleted: true, occurredAt: '2026-11-05T10:00:00.000Z' },
        { ...base, id: 'foreign_1', workspaceId: 'ws_foreign',
          connectionId: 'conn_foreign', canonicalType: 'order',
          providerEntityType: 'orders', providerEntityId: 'foreign',
          occurredAt: '2026-11-05T10:00:00.000Z' },
      ])
      const repo = await new DrizzleTenantStore(pg.db as never).forWorkspace('ws_one')
      const paymentFact = await repo.getCanonicalBusinessFact('conn_one', 'record_3')
      expect(paymentFact).toMatchObject({
        id: 'record_3', connectionId: 'conn_one', canonicalType: 'payment',
        amount: { amountMinor: 15500, currency: 'RUB' },
        expectedValue: null, paymentDirection: 'incoming', paymentConfirmed: true,
      })
      const orderFact = await repo.getCanonicalBusinessFact('conn_one', 'record_2')
      expect(orderFact).toMatchObject({
        id: 'record_2', canonicalType: 'order',
        amount: null, expectedValue: { amountMinor: 50000, currency: 'RUB' },
        paymentDirection: null, paymentConfirmed: null,
      })
      expect(JSON.stringify(paymentFact)).not.toMatch(
        /PRIVATE CUSTOMER|doc_1|pay_1|providerEntityId|attributes|identifiers/,
      )
      expect(await repo.getCanonicalBusinessFact('conn_foreign', 'foreign_1')).toBeNull()
      expect(await repo.getCanonicalBusinessFact('conn_one', 'record_deleted')).toBeNull()
      expect(await repo.getCanonicalBusinessFact('conn_one', 'record_unknown')).toBeNull()
      await expect(repo.getCanonicalBusinessFact('conn_one', '')).rejects.toThrow()


      const result = await repo.aggregateCanonicalRecords({
        connectionIds: ['conn_one', 'conn_foreign'], from, to,
      })
      expect(result).toEqual([
        { connectionId: 'conn_one', canonicalType: 'order',
          state: 'completed', observedRecords: 2 },
        { connectionId: 'conn_one', canonicalType: 'payment',
          state: null, observedRecords: 1 },
      ])
      expect(JSON.stringify(result)).not.toMatch(
        /PRIVATE CUSTOMER SECRET|doc_1|pay_1|foreign_1|displayLabel|attributes/,
      )
      expect(await repo.aggregateCanonicalRecords({
        connectionIds: ['conn_one'], canonicalType: 'order', from, to,
      })).toEqual([
        { connectionId: 'conn_one', canonicalType: 'order',
          state: 'completed', observedRecords: 2 },
      ])
      await expect(repo.aggregateCanonicalRecords({
        connectionIds: ['conn_one'], from: to, to: from,
      })).rejects.toThrow()
      await expect(repo.aggregateCanonicalRecords({
        connectionIds: ['conn_one', 'conn_one'], from, to,
      })).rejects.toThrow()

      const first = await repo.listCanonicalTimeline({
        connectionIds: ['conn_one', 'conn_foreign'], from, to, limit: 2,
      })
      expect(first.hasMore).toBe(true)
      expect(first.rows.map((row) => row.id)).toEqual(['record_2', 'record_3'])
      expect(first.rows[0]).toEqual({
        id: 'record_2', connectionId: 'conn_one', canonicalType: 'order',
        state: 'completed', occurredAt: '2026-11-06T10:00:00.000Z',
        updatedAt: '2026-11-05T10:00:00.000Z',
      })
      expect(JSON.stringify(first)).not.toMatch(
        /PRIVATE CUSTOMER|doc_2|pay_1|foreign_1|providerEntityType|attributes/,
      )
      const last = first.rows.at(-1)!
      const second = await repo.listCanonicalTimeline({
        connectionIds: ['conn_one', 'conn_foreign'], from, to, limit: 2,
        beforeOccurredAt: last.occurredAt, beforeId: last.id,
      })
      expect(second.rows.map((row) => row.id)).toEqual(['record_1'])
      expect(second.hasMore).toBe(false)
      expect((await repo.listCanonicalTimeline({
        connectionIds: ['conn_one'], canonicalType: 'payment', from, to, limit: 10,
      })).rows.map((row) => row.id)).toEqual(['record_3'])
      await expect(repo.listCanonicalTimeline({
        connectionIds: ['conn_one'], from, to, limit: 51,
      })).rejects.toThrow()
      await expect(repo.listCanonicalTimeline({
        connectionIds: ['conn_one'], from, to, limit: 1,
        beforeOccurredAt: '2026-11-04T10:00:00.000Z',
      })).rejects.toThrow()
    } finally { await pg.close() }
  })
})
