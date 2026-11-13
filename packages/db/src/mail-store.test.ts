import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import { DrizzleMailStore, MemoryMailStore, type MailAccount, type MailStore } from './mail-store'
import * as s from './schema'

const at = '2026-11-11T10:00:00.000Z'
const account: MailAccount = {
  id: 'mla_1',
  workspaceId: 'ws_mail',
  userId: 'user_1',
  address: 'sales@example.ru',
  displayName: 'Отдел продаж',
  imapHost: 'imap.example.ru',
  imapPort: 993,
  smtpHost: 'smtp.example.ru',
  smtpPort: 465,
  collectUnsorted: false,
  credential: {
    workspaceId: 'ws_mail',
    connectionId: 'mla_1',
    providerKey: 'mail',
    iv: 'iv',
    tag: 'tag',
    ciphertext: 'c',
    keyVersion: 1,
    createdAt: at,
    rotatedAt: null,
    expiresAt: null,
  },
  status: 'active',
  lastError: null,
  lastSyncAt: null,
  cursors: {},
  createdAt: at,
  updatedAt: at,
}

async function contract(store: MailStore) {
  expect(await store.insertAccount(account)).toBe(true)
  expect(await store.insertAccount({ ...account, id: 'mla_2' })).toBe(false)
  await store.updateAccount('ws_mail', 'mla_1', { cursors: { INBOX: { validity: '7', uid: 42 } } })
  expect((await store.getAccount('ws_mail', 'mla_1'))?.cursors['INBOX']?.uid).toBe(42)
  expect(await store.getAccount('ws_other', 'mla_1')).toBeNull()
  const message = {
    id: 'mlm_1',
    workspaceId: 'ws_mail',
    accountId: 'mla_1',
    messageId: '<a@b>',
    inReplyTo: null,
    direction: 'in' as const,
    fromAddress: 'client@x.ru',
    fromName: 'Клиент',
    to: [{ address: 'sales@example.ru', name: null }],
    subject: 'КП',
    body: 'Пришлите КП',
    hasAttachments: false,
    contactId: 'ct_1',
    dealId: 'dl_1',
    authorUserId: null,
    status: 'received' as const,
    error: null,
    sentAt: at,
    createdAt: at,
  }
  expect(await store.insertMessage(message)).toBe(true)
  expect(await store.insertMessage({ ...message, id: 'mlm_dup' })).toBe(false)
  expect((await store.listMessages('ws_mail', { dealId: 'dl_1', limit: 10 })).length).toBe(1)
  expect((await store.listMessages('ws_mail', { dealId: 'dl_1', limit: 10 }))[0]?.sentAt).toBe(at)
  expect((await store.listMessages('ws_mail', { contactId: 'ct_1', limit: 10 })).length).toBe(1)
  expect((await store.listMessages('ws_mail', { limit: 10 })).length).toBe(0)
  const token = 'tok_0123456789abcdefghij'
  expect(
    await store.insertMessage({
      ...message,
      id: 'mlm_out',
      messageId: '<out@shop.ru>',
      direction: 'out',
      trackToken: token,
    }),
  ).toBe(true)
  expect(await store.markOpened(token, '2026-11-12T10:00:00.000Z')).toBe(true)
  expect(await store.markOpened(token, '2026-11-12T11:00:00.000Z')).toBe(true)
  expect(await store.markOpened('tok_unknown_000000000000', at)).toBe(false)
  const out = (await store.listMessages('ws_mail', { dealId: 'dl_1', limit: 10 })).find(
    (item) => item.id === 'mlm_out',
  )
  expect(out).toMatchObject({ openedAt: '2026-11-12T10:00:00.000Z', openCount: 2 })
  const template = {
    id: 'mlt_1',
    workspaceId: 'ws_mail',
    name: 'КП',
    subject: 'КП',
    body: 'Здравствуйте, {{first_name}}',
    createdBy: 'usr_1',
    createdAt: at,
    updatedAt: at,
  }
  await store.saveTemplate(template)
  await store.saveTemplate({ ...template, name: 'КП 2' })
  await store.saveTemplate({ ...template, workspaceId: 'ws_other', name: 'чужой' })
  expect((await store.listTemplates('ws_mail')).map((item) => item.name)).toEqual(['КП 2'])
  expect(await store.deleteTemplate('ws_other', 'mlt_1')).toBe(false)
  expect(await store.deleteTemplate('ws_mail', 'mlt_1')).toBe(true)
  expect(await store.listTemplates('ws_mail')).toEqual([])
  expect(await store.deleteAccount('ws_mail', 'mla_1')).toBe(true)
  expect((await store.listMessages('ws_mail', { dealId: 'dl_1', limit: 10 })).length).toBe(0)
}

describe('mail store', () => {
  it('memory', async () => {
    await contract(new MemoryMailStore())
  })
  it('postgres', async () => {
    const pg = await createPgliteDb()
    try {
      await pg.db.insert(s.workspaces).values({
        id: 'ws_mail',
        name: 'Mail',
        baseCurrency: 'RUB',
        timezone: 'Europe/Moscow',
        locale: 'ru',
      })
      await contract(new DrizzleMailStore(pg.db as never))
    } finally {
      await pg.close()
    }
  })
})
