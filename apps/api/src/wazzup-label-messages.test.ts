/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory fakes of the repository contract */
import type { WorkspaceRepository } from '@aera/ingestion'
import { describe, expect, it } from 'vitest'
import {
  parseWazzupLabelMessageAdd,
  parseWazzupLabelMessageRevision,
  WazzupLabelMessageError,
  WazzupLabelMessageStore,
} from './wazzup-label-messages'

const NOW = new Date('2026-11-15T16:00:00.000Z')
const CHAT_TYPES = [
  'whatsapp',
  'whatsgroup',
  'viber',
  'instagram',
  'telegram',
  'telegroup',
  'vk',
  'avito',
  'max',
  'maxgroup',
] as const
const payload = (chatType: string, suffix = 1) => ({
  event: 'message.add',
  meta: {
    idempotency_key: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
    timestamp: Math.floor(NOW.getTime() / 1000),
  },
  data: [
    {
      message_id: `a14325c0-97c0-43dd-917e-f0ad7460b6a${suffix}`,
      channel_id: '5f3f029a-8e76-4203-9434-fd490f8db848',
      direction: 'inbound',
      timestamp: NOW.getTime(),
      text: 'REDACTED TEST ONLY',
      recipient: { chat_type: chatType, chat_id: 'test-chat_01' },
    },
  ],
})

describe('Wazzup Label official multichannel inbound messages', () => {
  it.each(CHAT_TYPES)('accepts the documented %s recipient type', (type) => {
    const result = parseWazzupLabelMessageAdd(payload(type), NOW)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      chatType: type,
      direction: 'inbound',
      chatId: 'test-chat_01',
    })
  })

  it('ignores unsupported future channel types rather than inventing coverage', () => {
    expect(parseWazzupLabelMessageAdd(payload('unofficial-channel'), NOW)).toEqual([])
  })

  it('does not accept invalid identities or forged envelope metadata', () => {
    expect(() =>
      parseWazzupLabelMessageAdd(
        {
          ...payload('telegram'),
          meta: { timestamp: Math.floor(NOW.getTime() / 1000), idempotency_key: 'not-a-uuid' },
        },
        NOW,
      ),
    ).toThrow(WazzupLabelMessageError)
    expect(() =>
      parseWazzupLabelMessageAdd(
        {
          ...payload('max'),
          data: [{ ...payload('max').data[0], channel_id: 'unsafe' }],
        },
        NOW,
      ),
    ).toThrow(WazzupLabelMessageError)
  })

  it('rejects replayed provider message IDs within one webhook body', () => {
    const message = payload('telegram')
    expect(() =>
      parseWazzupLabelMessageAdd(
        {
          ...message,
          data: [message.data[0], message.data[0]],
        },
        NOW,
      ),
    ).toThrow(WazzupLabelMessageError)
  })
})

describe('Wazzup Label message edits, deletions, files and quotes (checklist 16–21)', () => {
  const docs = new Map<string, any>()
  const repo = {
    workspaceId: 'ws_fixture',
    getWorkspaceDocument: async (collection: string, id: string) => docs.get(collection + ':' + id),
    listWorkspaceDocuments: async (collection: string) =>
      [...docs.values()].filter((item) => item.collection === collection),
    putWorkspaceDocument: async (item: any) => {
      docs.set(item.collection + ':' + item.id, item)
    },
  } as unknown as WorkspaceRepository
  const revision = (event: string, data: Record<string, unknown>) => ({
    event,
    meta: {
      idempotency_key: 'c14325c0-97c0-43dd-917e-f0ad7460b6a9',
      timestamp: Math.floor(NOW.getTime() / 1000),
    },
    data: [data],
  })

  it('reads an inbound file and a quote, then applies edit and delete once each', async () => {
    const add = payload('whatsapp')
    add.data[0] = {
      ...add.data[0]!,
      content_uri: 'https://store.wazzup24.com/file.jpg',
      quoted_message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a2',
    } as any
    const [message] = parseWazzupLabelMessageAdd(add, NOW)
    expect(message).toMatchObject({
      contentUri: 'https://store.wazzup24.com/file.jpg',
      quotedMessageId: 'a14325c0-97c0-43dd-917e-f0ad7460b6a2',
    })
    const store = new WazzupLabelMessageStore(Buffer.alloc(32, 5).toString('base64'))
    await store.append(repo, 'conn_fixture', [message!], NOW)
    const id = message!.messageId
    const edit = parseWazzupLabelMessageRevision(
      revision('message.edit', { message_id: id, text: 'Новый текст' }),
      NOW,
    )
    expect(await store.revise(repo, 'conn_fixture', edit, NOW)).toBe(1)
    // The same webhook again changes nothing.
    expect(await store.revise(repo, 'conn_fixture', edit, NOW)).toBe(0)
    expect((await store.listAll(repo, 'conn_fixture'))[0]).toMatchObject({
      text: 'Новый текст',
      edited: true,
    })
    const removal = parseWazzupLabelMessageRevision(
      revision('message.delete', { message_id: id }),
      NOW,
    )
    expect(await store.revise(repo, 'conn_fixture', removal, NOW)).toBe(1)
    expect((await store.listAll(repo, 'conn_fixture'))[0]).toMatchObject({
      text: null,
      contentUri: null,
      deleted: true,
    })
    // A revision of a message never stored is ignored, not invented.
    const unknown = parseWazzupLabelMessageRevision(
      revision('message.delete', { message_id: 'a14325c0-97c0-43dd-917e-f0ad7460b6a5' }),
      NOW,
    )
    expect(await store.revise(repo, 'conn_fixture', unknown, NOW)).toBe(0)
    expect(() =>
      parseWazzupLabelMessageRevision(revision('message.edit', { message_id: id }), NOW),
    ).toThrow(WazzupLabelMessageError)
  })
})
