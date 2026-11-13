import { describe, expect, it } from 'vitest'
import {
  DrizzleCalendarSyncStore,
  MemoryCalendarSyncStore,
  type CalendarBusySource,
  type CalendarSyncStore,
} from './calendar-sync-store'
import { createPgliteDb } from './index'
import * as s from './schema'

const at = '2026-11-11T10:00:00.000Z'
const source: CalendarBusySource = {
  id: 'cbs_1',
  workspaceId: 'ws_cal',
  ownerUserId: 'usr_a',
  provider: 'yandex',
  kind: 'caldav',
  label: 'Яндекс Календарь',
  credential: {
    workspaceId: 'ws_cal',
    connectionId: 'cbs_1',
    providerKey: 'calendar_ics',
    iv: 'iv',
    tag: 'tag',
    ciphertext: 'c',
    keyVersion: 1,
    createdAt: at,
    expiresAt: null,
  } as never,
  status: 'active',
  lastError: null,
  lastSyncAt: null,
  blockCount: 0,
  createdAt: at,
}

async function contract(store: CalendarSyncStore) {
  await store.saveSource(source)
  expect((await store.getSource('ws_cal', 'cbs_1'))?.kind).toBe('caldav')
  expect((await store.getSource('ws_cal', 'cbs_1'))?.provider).toBe('yandex')
  const item = {
    sourceId: 'cbs_1',
    workspaceId: 'ws_cal',
    eventId: 'ev_1',
    href: 'https://caldav.yandex.ru/c/ev_1.ics',
    etag: '"1"',
    fingerprint: 'abc',
    updatedAt: at,
  }
  await store.savePushItem(item)
  await store.savePushItem({ ...item, etag: '"2"', fingerprint: 'def' })
  expect(await store.listPushItems('cbs_1')).toEqual([{ ...item, etag: '"2"', fingerprint: 'def' }])
  await store.deletePushItem('cbs_1', 'ev_1')
  expect(await store.listPushItems('cbs_1')).toEqual([])
  await store.savePushItem(item)
  await store.deleteSource('ws_cal', 'cbs_1')
  expect(await store.listPushItems('cbs_1')).toEqual([])
}

describe('calendar sync store: CalDAV push items', () => {
  it('memory', async () => {
    await contract(new MemoryCalendarSyncStore())
  })

  it('drizzle', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_cal',
        name: 'Cal',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await contract(new DrizzleCalendarSyncStore(pg.db as never))
    } finally {
      await pg.close()
    }
  }, 60_000)
})
