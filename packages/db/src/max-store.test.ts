import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import { DrizzleMaxStore, MemoryMaxStore, type MaxAccount, type MaxStore } from './max-store'

async function contract(store: MaxStore) {
  await store.insertGrant({
    tokenDigest: 'digest-1',
    workspaceId: 'ws_1',
    userId: 'user_1',
    createdAt: '2026-10-27T00:00:00.000Z',
    expiresAt: '2026-10-27T00:15:00.000Z',
    consumedAt: null,
  })
  const consumed = await store.consumeGrant('digest-1', '2026-10-27T00:01:00.000Z')
  expect(consumed?.userId).toBe('user_1')
  expect(await store.consumeGrant('digest-1', '2026-10-27T00:02:00.000Z')).toBeNull()

  await store.insertGrant({
    tokenDigest: 'digest-expired',
    workspaceId: 'ws_1',
    userId: 'user_1',
    createdAt: '2026-10-27T00:00:00.000Z',
    expiresAt: '2026-10-27T00:01:00.000Z',
    consumedAt: null,
  })
  expect(await store.consumeGrant('digest-expired', '2026-10-27T00:02:00.000Z')).toBeNull()

  const account: MaxAccount = {
    maxUserId: '1001',
    workspaceId: 'ws_1',
    userId: 'user_1',
    chatId: '2001',
    username: 'one',
    firstName: 'One',
    lastName: null,
    language: 'ru',
    notificationsEnabled: true,
    digestEnabled: true,
    criticalAlertsEnabled: true,
    lastAlertFingerprint: null,
    lastDigestDate: null,
    linkedAt: '2026-10-27T00:01:00.000Z',
    lastSeenAt: '2026-10-27T00:01:00.000Z',
    stoppedAt: null,
  }
  expect(await store.linkAccount(account)).toBe('linked')
  expect((await store.getAccountByUserId('user_1'))?.chatId).toBe('2001')

  expect(
    await store.linkAccount({
      ...account,
      workspaceId: 'ws_2',
      userId: 'user_2',
      chatId: '2002',
    }),
  ).toBe('max_already_linked')
  expect((await store.getAccount('1001'))?.userId).toBe('user_1')

  expect(await store.stopAccount('1001', '2026-10-27T00:03:00.000Z')).toBe(true)
  expect((await store.getAccount('1001'))?.stoppedAt).toBe('2026-10-27T00:03:00.000Z')
  expect(await store.unlinkUser('ws_1', 'user_1')).toBe(true)
  expect(await store.getAccount('1001')).toBeNull()
}

describe('MAX store', () => {
  it('enforces one-time grants and binding isolation in memory', async () => {
    await contract(new MemoryMaxStore())
  })
})

describe('MAX durable receipt contract', () => {
  it('prevents duplicate processing and allows retry after a crash lease or a safe release', async () => {
    const store = new MemoryMaxStore()
    const at = '2026-11-05T11:00:00.000Z'
    expect(await store.claimInboundMessage('7001', 'mid-1', at)).toBe(true)
    expect(await store.claimInboundMessage('7001', 'mid-1', at)).toBe(false)
    expect(await store.claimInboundMessage('7001', 'mid-1', '2026-11-05T11:01:31.000Z')).toBe(true)
    await store.completeInboundMessage('7001', 'mid-1', '2026-11-05T11:01:32.000Z')
    expect(await store.claimInboundMessage('7001', 'mid-1', '2026-11-06T11:00:00.000Z')).toBe(false)
    expect(await store.claimInboundMessage('7001', 'mid-2', at)).toBe(true)
    await store.releaseInboundMessage('7001', 'mid-2')
    expect(await store.claimInboundMessage('7001', 'mid-2', at)).toBe(true)
  })
})

describe('MAX PostgreSQL-compatible receipt persistence', () => {
  it('keeps done receipts after creating a new store instance and fences a live lease', async () => {
    const pg = await createPgliteDb()
    try {
      const first = new DrizzleMaxStore(pg.db as never)
      const another = new DrizzleMaxStore(pg.db as never)
      const at = '2026-11-05T11:00:00.000Z'
      expect(await first.claimInboundMessage('7001', 'msg-1', at)).toBe(true)
      expect(await another.claimInboundMessage('7001', 'msg-1', at)).toBe(false)
      await first.completeInboundMessage('7001', 'msg-1', at)
      expect(await another.claimInboundMessage('7001', 'msg-1', '2026-11-06T11:00:00.000Z')).toBe(
        false,
      )
      expect(await another.claimInboundMessage('7001', 'msg-2', at)).toBe(true)
      await first.releaseInboundMessage('7001', 'msg-2')
      expect(await another.claimInboundMessage('7001', 'msg-2', at)).toBe(true)
    } finally {
      await pg.close()
    }
  })
})
