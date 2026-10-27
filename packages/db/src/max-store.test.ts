import { describe, expect, it } from 'vitest'
import { MemoryMaxStore, type MaxAccount, type MaxStore } from './max-store'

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
