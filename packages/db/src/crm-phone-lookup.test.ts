import type { CrmContact } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { MemoryCrmStore } from './crm-store'

const NOW = '2026-11-15T12:00:00.000Z'

function contact(workspaceId: string, id: string, phone: string): CrmContact {
  return {
    id, workspaceId, objectType: 'contact', firstName: id, lastName: null,
    email: null, phone, jobTitle: null, primaryCompanyId: null,
    ownerUserId: null, properties: {}, tagIds: [], version: 1,
    createdAt: NOW, updatedAt: NOW, createdBy: 'user_test',
    updatedBy: 'user_test', deletedAt: null,
  }
}

describe('CRM normalized phone lookup (memory store; fast regression)', () => {
  it('matches formatted Russian prefixes but never guesses from an international suffix', async () => {
    const store = new MemoryCrmStore()
    await store.insertRecord(contact('ws_owner', 'ru7', '+7 (999) 000-11-22'), [])
    await store.insertRecord(contact('ws_owner', 'uk', '+44 7999 000 11 22'), [])
    await store.insertRecord(contact('ws_other', 'other_tenant', '+7 999 000 11 22'), [])
    const find = (phoneDigits: string) => store.listRecords('ws_owner', 'contact', {
      phoneDigits, sort: 'updatedAt', direction: 'desc', limit: 2,
    })
    expect((await find('79990001122')).items.map((row) => row.id)).toEqual(['ru7'])
    expect((await find('+7 (999) 000-11-22')).items.map((row) => row.id)).toEqual(['ru7'])
    expect((await find('4479990001122')).items.map((row) => row.id)).toEqual(['uk'])
    expect((await find('9990001122')).items).toEqual([])
    expect((await find('1122')).items).toEqual([])

    await store.insertRecord(contact('ws_owner', 'ru8', '8-999-000-11-22'), [])
    const ambiguous = await find('79990001122')
    expect(ambiguous.items.map((row) => row.id).sort()).toEqual(['ru7', 'ru8'])
    await store.insertRecord(contact('ws_owner', 'ru_extra', '79990001122'), [])
    const truncated = await find('79990001122')
    expect(truncated.items).toHaveLength(2)
    expect(truncated.nextCursor).not.toBeNull()
  })
})
