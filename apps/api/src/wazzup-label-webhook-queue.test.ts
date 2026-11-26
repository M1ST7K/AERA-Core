/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory fakes of the repository contract */
import { describe, expect, it } from 'vitest'
import type { WorkspaceRepository } from '@aera/ingestion'
import { WazzupLabelQueueError, WazzupLabelWebhookQueue } from './wazzup-label-webhook-queue'
import { WazzupLabelMessageStore, parseWazzupLabelMessageAdd } from './wazzup-label-messages'

const NOW = new Date('2026-11-20T11:00:00.000Z')
const KEY = Buffer.alloc(32, 17).toString('base64')
const WORKSPACE = 'ws_owner'
const CONNECTION = 'conn_1234'
const WEBHOOK_ID = '9ef07b18-e95f-4ba1-9981-63d95d8ed468'
const MESSAGE = 'a14325c0-97c0-43dd-917e-f0ad7460b6a9'
const CHANNEL = '5f3f029a-8e76-4203-9434-fd490f8db848'
const inbound = (id = WEBHOOK_ID) => ({
  event: 'message.add',
  data: [
    {
      message_id: MESSAGE,
      channel_id: CHANNEL,
      direction: 'inbound',
      timestamp: NOW.getTime(),
      text: 'SECRET_BODY',
      recipient: { chat_type: 'whatsapp', chat_id: '79990001122' },
    },
  ],
  meta: { idempotency_key: id, timestamp: Math.floor(NOW.getTime() / 1000) },
})
function setup(workspaceId = WORKSPACE) {
  const docs = new Map<string, any>()
  let throwWrite = false
  const repo = {
    workspaceId,
    getWorkspaceDocument: async (collection: string, id: string) => docs.get(collection + ':' + id),
    listWorkspaceDocuments: async (collection: string) =>
      [...docs.values()].filter((item) => item.collection === collection),
    putWorkspaceDocument: async (doc: any) => {
      if (throwWrite) throw new Error('SIMULATED_DB_DOWN')
      docs.set(doc.collection + ':' + doc.id, doc)
    },
    deleteWorkspaceDocument: async (collection: string, id: string) =>
      docs.delete(collection + ':' + id),
  } as unknown as WorkspaceRepository
  return {
    repo,
    docs,
    throwNextWrite: () => {
      throwWrite = true
    },
  }
}
describe('Wazzup Label durable fast-ACK queue', () => {
  it('stores a validated encrypted receipt before acknowledging and de-duplicates retries', async () => {
    const { repo, docs } = setup()
    const queue = new WazzupLabelWebhookQueue(KEY)
    expect(await queue.accept(repo, CONNECTION, inbound(), NOW)).toBe(true)
    expect(await queue.accept(repo, CONNECTION, inbound(), NOW)).toBe(false)
    // A replaying attacker or upstream bug must not turn a changed event into
    // an accepted duplicate just by reusing idempotency_key.
    const altered = inbound()
    altered.data[0]!.text = 'ALTERED_SECRET'
    await expect(queue.accept(repo, CONNECTION, altered, NOW)).rejects.toBeInstanceOf(
      WazzupLabelQueueError,
    )
    expect(docs.size).toBe(1)
    const encoded = JSON.stringify([...docs.values()])
    expect(encoded).not.toContain('SECRET_BODY')
    expect(encoded).not.toContain('79990001122')
    expect(await queue.pendingConnections(repo)).toEqual([CONNECTION])
    expect(await queue.pendingConnections(setup('ws_foreign').repo)).toEqual([])
  })

  it('fails closed on missing metadata, invalid status and DB unavailability', async () => {
    const { repo, docs, throwNextWrite } = setup()
    const queue = new WazzupLabelWebhookQueue(KEY)
    await expect(
      queue.accept(
        repo,
        CONNECTION,
        {
          ...inbound(),
          meta: { timestamp: Math.floor(NOW.getTime() / 1000) },
        },
        NOW,
      ),
    ).rejects.toBeInstanceOf(WazzupLabelQueueError)
    await expect(
      queue.accept(
        repo,
        CONNECTION,
        {
          event: 'channel.status_update',
          data: [{ channel_id: CHANNEL, status: 'Not legal!', reason: null }],
          meta: inbound().meta,
        },
        NOW,
      ),
    ).rejects.toBeInstanceOf(WazzupLabelQueueError)
    throwNextWrite()
    await expect(queue.accept(repo, CONNECTION, inbound(), NOW)).rejects.toThrow(
      'SIMULATED_DB_DOWN',
    )
    expect(docs.size).toBe(0)
  })

  it('retains the receipt after a transient failure and replays it exactly once', async () => {
    const { repo, docs } = setup()
    const queue = new WazzupLabelWebhookQueue(KEY)
    const messages = new WazzupLabelMessageStore(KEY)
    await queue.accept(repo, CONNECTION, inbound(), NOW)
    const transient = async () => {
      throw new Error('SIMULATED_APPLY_FAILURE')
    }
    await expect(queue.drain(repo, CONNECTION, transient)).rejects.toThrow(
      'SIMULATED_APPLY_FAILURE',
    )
    expect(docs.size).toBe(1)
    expect(
      await queue.drain(repo, CONNECTION, async ({ body, receivedAt }) => {
        const at = new Date(receivedAt)
        await messages.append(repo, CONNECTION, parseWazzupLabelMessageAdd(body, at), at)
      }),
    ).toBe(1)
    expect((await messages.listAll(repo, CONNECTION)).length).toBe(1)
    expect(await queue.drain(repo, CONNECTION, transient)).toBe(0)
  })

  it('rejects a tampered ciphertext without running business effects', async () => {
    const { repo, docs } = setup()
    const queue = new WazzupLabelWebhookQueue(KEY)
    await queue.accept(repo, CONNECTION, inbound(), NOW)
    const first = [...docs.values()][0]
    docs.set(first.collection + ':' + first.id, {
      ...first,
      doc: { ...first.doc, ciphertext: 'v1.evil.bad.corrupt' },
    })
    let processed = false
    await expect(
      queue.drain(repo, CONNECTION, async () => {
        processed = true
      }),
    ).rejects.toBeInstanceOf(WazzupLabelQueueError)
    expect(processed).toBe(false)
    expect(docs.size).toBe(1)
  })

  it('isolates connection cleanup and pending receipts by tenant', async () => {
    const { repo, docs } = setup()
    const queue = new WazzupLabelWebhookQueue(KEY)
    await queue.accept(repo, CONNECTION, inbound(), NOW)
    await queue.accept(repo, 'conn_other', inbound(), NOW)
    expect(docs.size).toBe(2)
    await queue.clear(repo, CONNECTION)
    expect(docs.size).toBe(1)
    expect(await queue.pendingConnections(repo)).toEqual(['conn_other'])
    await queue.clear(repo, 'conn_other')
    expect(docs.size).toBe(0)
  })
})
