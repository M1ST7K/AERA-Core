/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory fakes of the repository contract */
import { describe, expect, it } from 'vitest'
import type { WorkspaceRepository } from '@aera/ingestion'
import {
  parseWazzupLabelDelivery,
  parseWazzupLabelChannel,
  parseWazzupLabelQr,
  WazzupLabelEventError,
  WazzupLabelEventStore,
} from './wazzup-label-event-state'

const NOW = new Date('2026-11-20T09:00:00.000Z')
const MESSAGE_ID = 'a14325c0-97c0-43dd-917e-f0ad7460b6a9'
const CHANNEL_ID = '5f3f029a-8e76-4203-9434-fd490f8db848'
const KEY = Buffer.alloc(32, 23).toString('base64')
function payload(
  event: string,
  data: Record<string, unknown>,
  timestamp = Math.floor(NOW.getTime() / 1000),
) {
  return {
    event,
    data: [data],
    meta: {
      idempotency_key: '9ef07b18-e95f-4ba1-9981-63d95d8ed468',
      timestamp,
    },
  }
}
function repository(workspaceId = 'ws_fixture') {
  const docs = new Map<string, any>()
  const repo = {
    workspaceId,
    getWorkspaceDocument: async (collection: string, id: string) => docs.get(collection + ':' + id),
    listWorkspaceDocuments: async (collection: string) =>
      [...docs.values()].filter((item) => item.collection === collection),
    putWorkspaceDocument: async (item: any) => {
      docs.set(item.collection + ':' + item.id, item)
    },
    deleteWorkspaceDocument: async (collection: string, id: string) => {
      docs.delete(collection + ':' + id)
    },
  } as unknown as WorkspaceRepository
  return { docs, repo }
}
describe('Wazzup Label encrypted webhook delivery/channel evidence', () => {
  it('validates official delivery and channel payloads, including request-only statuses', () => {
    expect(
      parseWazzupLabelDelivery(
        payload('message.status_update', {
          message_id: MESSAGE_ID,
          request_id: null,
          status: 'delivered',
          reason: null,
        }),
        NOW,
      )[0],
    ).toMatchObject({ messageId: MESSAGE_ID, status: 'delivered' })
    expect(
      parseWazzupLabelDelivery(
        payload('message.status_update', {
          message_id: null,
          request_id: MESSAGE_ID,
          status: 'failed',
          reason: 'bad_contact',
        }),
        NOW,
      )[0],
    ).toMatchObject({ messageId: null, status: 'failed' })
    expect(
      parseWazzupLabelChannel(
        payload('channel.status_update', {
          channel_id: CHANNEL_ID,
          status: 'disabled',
          reason: 'unauthorized',
        }),
        NOW,
      )[0],
    ).toMatchObject({ channelId: CHANNEL_ID, status: 'disabled' })
  })
  it('fails closed on invalid status, missing IDs, malformed batches and replay metadata', () => {
    for (const event of [
      payload('message.status_update', {
        message_id: null,
        request_id: null,
        status: 'sent',
        reason: null,
      }),
      payload('message.status_update', {
        message_id: MESSAGE_ID,
        request_id: null,
        status: 'pwned',
        reason: null,
      }),
      payload('message.status_update', {
        message_id: MESSAGE_ID,
        request_id: null,
        status: 'read',
        reason: 'PRIVATE',
      }),
      payload('channel.status_update', {
        channel_id: CHANNEL_ID,
        status: 'active',
        reason: 'unauthorized',
      }),
      payload(
        'message.status_update',
        { message_id: MESSAGE_ID, request_id: null, status: 'read', reason: null },
        Math.floor(NOW.getTime() / 1000) + 400,
      ),
    ]) {
      expect(() =>
        event.event === 'channel.status_update'
          ? parseWazzupLabelChannel(event, NOW)
          : parseWazzupLabelDelivery(event, NOW),
      ).toThrow(WazzupLabelEventError)
    }
  })
  it('keeps evidence encrypted, idempotent and tenant-isolated across out-of-order retries', async () => {
    const own = repository()
    const other = repository('ws_foreign')
    const store = new WazzupLabelEventStore(KEY)
    const first = parseWazzupLabelDelivery(
      payload('message.status_update', {
        message_id: MESSAGE_ID,
        request_id: null,
        status: 'delivered',
        reason: null,
      }),
      NOW,
    )
    await store.delivery(own.repo, 'conn_one', first, NOW)
    await store.delivery(own.repo, 'conn_one', first, NOW)
    expect(own.docs.size).toBe(1)
    expect(JSON.stringify([...own.docs.values()])).not.toContain(MESSAGE_ID)
    expect(JSON.stringify([...own.docs.values()])).not.toContain('delivered')
    expect((await store.deliveryByMessage(own.repo, 'conn_one')).get(MESSAGE_ID)).toBe('delivered')
    expect((await store.deliveryByMessage(own.repo, 'conn_other')).size).toBe(0)
    expect((await store.deliveryByMessage(other.repo, 'conn_one')).size).toBe(0)
    await store.delivery(
      own.repo,
      'conn_one',
      parseWazzupLabelDelivery(
        payload(
          'message.status_update',
          { message_id: MESSAGE_ID, request_id: null, status: 'accepted', reason: null },
          Math.floor(NOW.getTime() / 1000) - 30,
        ),
        NOW,
      ),
      NOW,
    )
    expect((await store.deliveryByMessage(own.repo, 'conn_one')).get(MESSAGE_ID)).toBe('delivered')
    await store.channels(
      own.repo,
      'conn_one',
      parseWazzupLabelChannel(
        payload('channel.status_update', {
          channel_id: CHANNEL_ID,
          status: 'disabled',
          reason: 'unauthorized',
        }),
        NOW,
      ),
      NOW,
    )
    expect(JSON.stringify([...own.docs.values()])).not.toContain(CHANNEL_ID)
    await store.clear(own.repo, 'conn_one')
    expect(own.docs.size).toBe(0)
  })
  it('does not lose a read update with the same one-second provider timestamp', async () => {
    const { repo } = repository()
    const store = new WazzupLabelEventStore(KEY)
    const make = (status: 'sent' | 'read') =>
      parseWazzupLabelDelivery(
        payload('message.status_update', {
          message_id: MESSAGE_ID,
          request_id: null,
          status,
          reason: null,
        }),
        NOW,
      )
    await store.delivery(repo, 'conn_one', make('sent'), NOW)
    await store.delivery(repo, 'conn_one', make('read'), NOW)
    await store.delivery(repo, 'conn_one', make('sent'), NOW)
    expect((await store.deliveryByMessage(repo, 'conn_one')).get(MESSAGE_ID)).toBe('read')
  })
  it('persists request-id-only statuses without inventing delivered message bubbles', async () => {
    const { repo, docs } = repository()
    const store = new WazzupLabelEventStore(KEY)
    await store.delivery(
      repo,
      'conn_one',
      parseWazzupLabelDelivery(
        payload('message.status_update', {
          message_id: null,
          request_id: MESSAGE_ID,
          status: 'failed',
          reason: 'bad_contact',
        }),
        NOW,
      ),
      NOW,
    )
    expect(docs.size).toBe(1)
    expect((await store.deliveryByMessage(repo, 'conn_one')).size).toBe(0)
  })
  it('correlates request-only delivery only after signed request+message linkage', async () => {
    const { repo } = repository()
    const store = new WazzupLabelEventStore(KEY)
    const requestId = '68a6e0ac-e56a-4f08-a3a0-f45bd73387fa'
    const update = (
      message_id: string | null,
      request_id: string | null,
      status: 'accepted' | 'delivered',
    ) =>
      parseWazzupLabelDelivery(
        payload('message.status_update', {
          message_id,
          request_id,
          status,
          reason: null,
        }),
        NOW,
      )
    await store.delivery(repo, 'conn_one', update(null, requestId, 'delivered'), NOW)
    expect((await store.deliveryByMessage(repo, 'conn_one')).size).toBe(0)
    await store.delivery(repo, 'conn_one', update(MESSAGE_ID, requestId, 'accepted'), NOW)
    expect((await store.deliveryByMessage(repo, 'conn_one')).get(MESSAGE_ID)).toBe('delivered')
    // Provider may send a later message-only status; it must not erase the
    // requestId bridge established by an earlier signed combined update.
    await store.delivery(repo, 'conn_one', update(MESSAGE_ID, null, 'delivered'), NOW)
    expect((await store.deliveryByMessage(repo, 'conn_one')).get(MESSAGE_ID)).toBe('delivered')
    expect((await store.deliveryByMessage(repo, 'conn_other')).size).toBe(0)
  })

  it('returns only tenant-verified per-channel status and clears it on disconnect', async () => {
    const own = repository()
    const foreign = repository('ws_foreign')
    const store = new WazzupLabelEventStore(KEY)
    await store.channels(
      own.repo,
      'conn_one',
      parseWazzupLabelChannel(
        payload('channel.status_update', {
          channel_id: CHANNEL_ID,
          status: 'disabled',
          reason: 'unauthorized',
        }),
        NOW,
      ),
      NOW,
    )
    expect((await store.channelStatuses(own.repo, 'conn_one')).get(CHANNEL_ID)).toBe('disabled')
    expect((await store.channelStatuses(own.repo, 'conn_other')).size).toBe(0)
    expect((await store.channelStatuses(foreign.repo, 'conn_one')).size).toBe(0)
    await store.clear(own.repo, 'conn_one')
    expect((await store.channelStatuses(own.repo, 'conn_one')).size).toBe(0)
  })
})

describe('Wazzup Label channel QR and states (checklist 09–11)', () => {
  const QR_IMAGE = 'data:image/png;base64,' + 'iVBORw0KGgo'.repeat(4)

  it('keeps any provider state in snake_case, so 2FA and QR states reach the cabinet', () => {
    const states = ['waitForPassword', 'qr_idle', 'phoneUnavailable', 'active'].map(
      (status) =>
        parseWazzupLabelChannel(
          payload('channel.status_update', { channel_id: CHANNEL_ID, status, reason: null }),
          NOW,
        )[0]!.status,
    )
    expect(states).toEqual(['wait_for_password', 'qr_idle', 'phone_unavailable', 'active'])
    expect(() =>
      parseWazzupLabelChannel(
        payload('channel.status_update', { channel_id: CHANNEL_ID, status: '<b>', reason: null }),
        NOW,
      ),
    ).toThrow(WazzupLabelEventError)
  })

  it('stores the newest QR encrypted and shows it only while it is fresh', async () => {
    const { repo } = repository()
    const store = new WazzupLabelEventStore(KEY)
    const update = parseWazzupLabelQr(
      payload('channel.qr_update', { channel_id: CHANNEL_ID, qr: QR_IMAGE }),
      NOW,
    )
    await store.qr(repo, 'conn_fixture', update, NOW)
    // Redelivery of the same webhook changes nothing.
    await store.qr(repo, 'conn_fixture', update, NOW)
    expect(await store.latestQr(repo, 'conn_fixture', CHANNEL_ID, NOW)).toEqual({
      qr: QR_IMAGE,
      receivedAt: '2026-11-20T09:00:00.000Z',
    })
    const later = new Date(NOW.getTime() + 121_000)
    expect(await store.latestQr(repo, 'conn_fixture', CHANNEL_ID, later)).toBeNull()
    expect(await store.latestQr(repo, 'conn_other', CHANNEL_ID, NOW)).toBeNull()
    expect(
      JSON.stringify([...(await repo.listWorkspaceDocuments('wazzup-label.channel-qr.v1'))]),
    ).not.toContain('iVBOR')
    expect(() =>
      parseWazzupLabelQr(
        payload('channel.qr_update', { channel_id: CHANNEL_ID, qr: 'javascript:alert(1)' }),
        NOW,
      ),
    ).toThrow(WazzupLabelEventError)
  })
})
