import { afterEach, describe, expect, it } from 'vitest'
import { MVP_ENTITLEMENTS } from '@aera/domain'
import { createPgliteDb, DrizzleAuthStore, DrizzleTelegramStore, DrizzleTenantStore } from './index'

const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  while (closers.length) await closers.pop()!()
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
      isPlatformAdmin: false,
      lastSeenAt: at,
    })
    await telegram.setPreferences('42424242', { digestEnabled: false }, at)
    expect((await telegram.getAccount('42424242'))?.digestEnabled).toBe(false)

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
  }, 30_000) // a fresh PGlite with every migration takes ~3 s, more on a loaded CI runner
})
