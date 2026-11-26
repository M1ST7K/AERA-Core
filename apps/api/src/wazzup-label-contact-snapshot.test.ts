/* eslint-disable @typescript-eslint/no-explicit-any -- in-memory fakes of the repository contract */
import { describe, expect, it } from 'vitest'
import type { WorkspaceRepository } from '@aera/ingestion'
import { WazzupLabelContactSnapshot } from './wazzup-label-contact-snapshot'
import type { WazzupContact } from './wazzup-label-contacts-import'

const ws1 = 'ws_00000000-0000-4000-8000-000000000001'
const ws2 = 'ws_00000000-0000-4000-8000-000000000002'
const date = new Date('2026-11-13T17:00:00.000Z')
const contact = (id: string): WazzupContact => ({
  id,
  name: 'PRIVATE NAME ' + id,
  responsibleUserId: 'crm-user-1',
  contactData: [{ chatType: 'whatsapp', chatId: '79990001122' }],
  uri: '/api/v2/contacts/' + id,
})

function setup(workspaceId: string) {
  const data = new Map<string, any>()
  let failAfter = -1
  let writes = 0
  const repo = {
    workspaceId,
    getWorkspaceDocument: async (collection: string, id: string) => data.get(collection + ':' + id),
    putWorkspaceDocument: async (doc: any) => {
      writes++
      if (failAfter === writes) throw new Error('fixture DB failure')
      if (doc.workspaceId !== workspaceId) throw new Error('cross-workspace')
      data.set(doc.collection + ':' + doc.id, doc)
    },
    deleteWorkspaceDocument: async (collection: string, id: string) =>
      data.delete(collection + ':' + id),
  } as unknown as WorkspaceRepository
  return {
    data,
    repo,
    failNextWriteAt(position: number) {
      failAfter = writes + position
    },
  }
}

describe('Wazzup Label encrypted workspace contact snapshot', () => {
  const cipher = new WazzupLabelContactSnapshot(Buffer.alloc(32, 12).toString('base64'))

  it('stores only opaque HMAC document ids and AES-GCM ciphertext, with manifest published last', async () => {
    const t = setup(ws1)
    expect(await cipher.save(t.repo, [contact('id-one'), contact('id-two')], date)).toEqual({
      count: 2,
      syncAt: date.toISOString(),
    })
    const keys = [...t.data.keys()]
    const text = JSON.stringify([...t.data.values()])
    expect(text).not.toContain('PRIVATE NAME')
    expect(text).not.toContain('79990001122')
    expect(text).not.toContain('id-one')
    expect(keys.filter((x) => x.startsWith('wazzup-label.contacts.v1:'))).toHaveLength(2)
    for (const key of keys.filter((x) => x.startsWith('wazzup-label.contacts.v1:')))
      expect(key.split(':')[1]).toMatch(/^[a-f0-9]{64}$/)
    const list = await cipher.list(t.repo)
    expect(list.items.map((x) => x.id)).toEqual(['id-one', 'id-two'])
    expect(list.total).toBe(2)
  })

  it('does not corrupt previous published snapshot if a replacement batch fails midway', async () => {
    const t = setup(ws1)
    await cipher.save(t.repo, [contact('old')], date)
    t.failNextWriteAt(2)
    await expect(
      cipher.save(
        t.repo,
        [contact('new-1'), contact('new-2')],
        new Date('2026-11-13T17:05:00.000Z'),
      ),
    ).rejects.toThrow('WAZZUP_CONTACT_SNAPSHOT_FAILED')
    expect((await cipher.list(t.repo)).items.map((x) => x.id)).toEqual(['old'])
    expect(
      [...t.data.keys()].filter((x) => x.startsWith('wazzup-label.contacts.v1:')),
    ).toHaveLength(1)
  })

  it('replaces the complete generation, and revocation deletes manifest and documents', async () => {
    const t = setup(ws1)
    await cipher.save(t.repo, [contact('old')], date)
    await cipher.save(t.repo, [contact('replacement')], new Date('2026-11-13T17:10:00.000Z'))
    expect((await cipher.list(t.repo)).items.map((x) => x.id)).toEqual(['replacement'])
    expect(
      [...t.data.keys()].filter((x) => x.startsWith('wazzup-label.contacts.v1:')),
    ).toHaveLength(1)
    await cipher.clear(t.repo)
    expect(await cipher.list(t.repo)).toEqual({ items: [], total: 0, syncAt: null })
    expect(t.data.size).toBe(0)
  })

  it('binds encrypted contact ciphertext to workspace-specific AAD', async () => {
    const a = setup(ws1)
    const b = setup(ws2)
    await cipher.save(a.repo, [contact('customer')], date)
    for (const [key, value] of a.data) b.data.set(key, value)
    await expect(cipher.list(b.repo)).rejects.toThrow()
  })
})
