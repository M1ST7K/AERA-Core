import { afterEach, describe, expect, it } from 'vitest'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import {
  createPgliteDb,
  DrizzleAuthStore,
  DrizzleTelegramStore,
  DrizzleTenantStore,
  MemoryTelegramStore,
  type TelegramStore,
} from './index'

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (closers.length) await closers.pop()!()
})

/** Both stores must agree: the language is a preference like the notification switches. */
async function expectLanguageContract(store: TelegramStore, id: string, at: string) {
  await store.setPreferences(id, { language: 'ru' }, at)
  let account = await store.getAccount(id)
  expect(account?.language).toBe('ru')
  // Changing the language leaves the other preferences alone, and vice versa.
  expect(account?.digestEnabled).toBe(false)
  await store.setPreferences(id, { criticalAlertsEnabled: false }, at)
  account = await store.getAccount(id)
  expect(account?.language).toBe('ru')
  await store.setPreferences(id, { language: 'en' }, at)
  expect((await store.listAccounts()).find((x) => x.telegramUserId === id)?.language).toBe('en')
  // A re-link (upsert) keeps whatever language the caller passes.
  await store.upsertAccount({ ...(await store.getAccount(id))!, language: 'ru', lastSeenAt: at })
  expect((await store.getAccount(id))?.language).toBe('ru')
}

describe('MemoryTelegramStore', () => {
  it('atomically rejects binding a second Telegram ID or taking a foreign ID', async () => {
    const telegram = new MemoryTelegramStore()
    const at = '2026-11-09T00:00:00.000Z'
    const value = {
      telegramUserId: '1001',
      workspaceId: 'ws_one',
      userId: 'user_one',
      username: null,
      firstName: 'One',
      lastName: null,
      notificationsEnabled: true,
      digestEnabled: true,
      criticalAlertsEnabled: true,
      language: 'ru' as const,
      isPlatformAdmin: false,
      lastSeenAt: at,
    }
    expect(await telegram.linkAccountOnce(value)).toBe('new')
    expect(await telegram.linkAccountOnce(value)).toBe('existing')
    expect(await telegram.linkAccountOnce({ ...value, telegramUserId: '1002' })).toBe('conflict')
    expect(await telegram.linkAccountOnce({ ...value, userId: 'user_two' })).toBe('conflict')
    expect((await telegram.getAccount('1001'))?.userId).toBe('user_one')
    expect(await telegram.getAccount('1002')).toBeUndefined()
  })

  it('persists the language preference like the PostgreSQL store', async () => {
    const telegram = new MemoryTelegramStore()
    const at = '2026-10-08T12:00:00.000Z'
    await telegram.upsertAccount({
      telegramUserId: '7',
      workspaceId: 'ws_memory',
      userId: 'usr_memory',
      username: null,
      firstName: 'AERA',
      lastName: null,
      notificationsEnabled: true,
      digestEnabled: false,
      criticalAlertsEnabled: true,
      language: 'en',
      isPlatformAdmin: false,
      lastSeenAt: at,
    })
    expect((await telegram.getAccount('7'))?.language).toBe('en')
    await expectLanguageContract(telegram, '7', at)
  })
})

describe('DrizzleTelegramStore', () => {
  it('persists a linked account, preferences and support ticket', async () => {
    const pg = await createPgliteDb()
    closers.push(pg.close)
    const auth = new DrizzleAuthStore(pg.db)
    const tenants = new DrizzleTenantStore(pg.db)
    const telegram = new DrizzleTelegramStore(pg.db)
    const at = '2026-10-08T12:00:00.000Z'

    await auth.ensureUser({
      id: 'usr_telegram_test',
      email: 'telegram-test@aera.invalid',
      displayName: 'Telegram Test',
      createdAt: at,
      disabledAt: null,
    })
    await tenants.createOwnedWorkspace(
      {
        id: 'ws_telegram_test',
        name: 'Telegram Workspace',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru-RU',
        isDemo: false,
        entitlements: MVP_ENTITLEMENTS,
        expectedBusinessSources: 1,
      },
      'usr_telegram_test',
    )

    await telegram.upsertAccount({
      telegramUserId: '42424242',
      workspaceId: 'ws_telegram_test',
      userId: 'usr_telegram_test',
      username: 'aera_test',
      firstName: 'AERA',
      lastName: null,
      notificationsEnabled: true,
      digestEnabled: true,
      criticalAlertsEnabled: true,
      language: 'en',
      isPlatformAdmin: false,
      lastSeenAt: at,
    })
    expect((await telegram.getAccount('42424242'))?.language).toBe('en')
    const original = (await telegram.getAccount('42424242'))!
    expect(await telegram.linkAccountOnce(original)).toBe('existing')
    expect(await telegram.linkAccountOnce({ ...original, telegramUserId: '51515151' })).toBe(
      'conflict',
    )
    await auth.ensureUser({
      id: 'usr_second_telegram_test',
      email: 'second-telegram-test@aera.invalid',
      displayName: 'Another user',
      createdAt: at,
      disabledAt: null,
    })
    expect(
      await telegram.linkAccountOnce({ ...original, userId: 'usr_second_telegram_test' }),
    ).toBe('conflict')
    expect((await telegram.getAccount('42424242'))?.userId).toBe('usr_telegram_test')
    expect(await telegram.getAccount('51515151')).toBeUndefined()
    await telegram.setPreferences('42424242', { digestEnabled: false }, at)
    expect((await telegram.getAccount('42424242'))?.digestEnabled).toBe(false)
    await expectLanguageContract(telegram, '42424242', at)

    const ticket = await telegram.createTicket({
      workspaceId: 'ws_telegram_test',
      telegramUserId: '42424242',
      userId: 'usr_telegram_test',
      subject: 'Sync issue',
      message: 'CRM did not refresh',
      at,
    })
    expect((await telegram.listOpenTickets()).map((x) => x.id)).toContain(ticket.id)
    expect((await telegram.resolveTicket(ticket.id, 'Fixed', at))?.status).toBe('resolved')
  }, 30_000)
})
