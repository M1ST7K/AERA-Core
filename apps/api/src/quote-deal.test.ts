import {
  CrmNativeRecordsStore,
  MemoryCabinetOverlay,
  MemoryCrmStore,
  MemoryNativeRecordsStore,
} from '@aera/db'
import type { CrmDeal, NativeCommandContext } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { applyAcceptedQuoteToDeal } from './quote-deal'

const NOW = '2026-10-23T12:00:00.000Z'

const deal = (amountMinor: number | null): CrmDeal => ({
  id: 'dl_1',
  workspaceId: 'ws',
  objectType: 'deal',
  ownerUserId: 'owner',
  properties: {},
  tagIds: [],
  version: 1,
  createdAt: NOW,
  updatedAt: NOW,
  createdBy: 'owner',
  updatedBy: null,
  deletedAt: null,
  name: 'Сделка',
  pipelineId: 'pl_1',
  stageId: 'stg_1',
  amountMinor,
  currency: 'RUB',
  amountSource: 'manual',
  expectedCloseDate: null,
  stageChangedAt: NOW,
  closedAt: null,
})

const ctx = (actorId: string): NativeCommandContext => ({
  now: NOW,
  actorId,
  origin: 'user',
  confirmed: true,
  correlationId: null,
  idempotencyKey: null,
  route: 'POST /records',
  bodyHash: 'test',
  activeMemberIds: [actorId],
  allocateId: (prefix) => `${prefix}_1`,
})

describe('accepted quote deal amount', () => {
  it('writes the expected amount onto the CRM deal and leaves a null amount untouched', async () => {
    const crm = new MemoryCrmStore()
    const records = new MemoryNativeRecordsStore()
    await crm.insertRecord(deal(null), [])
    await applyAcceptedQuoteToDeal({
      crm,
      records,
      workspaceId: 'ws',
      actorId: 'owner',
      now: NOW,
      quoteId: 'cquote_1',
      dealRef: { type: 'deal', id: 'dl_1' },
      expectedAmountMinor: 250000,
      currency: 'RUB',
    })
    const updated = await crm.getRecord('ws', 'deal', 'dl_1')
    expect(updated && updated.objectType === 'deal' ? updated.amountMinor : null).toBe(250000)

    const untouched = new MemoryCrmStore()
    await untouched.insertRecord(deal(null), [])
    await applyAcceptedQuoteToDeal({
      crm: untouched,
      records,
      workspaceId: 'ws',
      actorId: 'owner',
      now: NOW,
      quoteId: 'cquote_2',
      dealRef: { type: 'deal', id: 'dl_1' },
      expectedAmountMinor: null,
      currency: 'RUB',
    })
    const still = await untouched.getRecord('ws', 'deal', 'dl_1')
    expect(still && still.objectType === 'deal' ? still.amountMinor : 0).toBeNull()
  })

  it('writes the same amount onto the cabinet deal stored in CRM', async () => {
    const crm = new MemoryCrmStore()
    const records = new CrmNativeRecordsStore(crm, new MemoryCabinetOverlay())
    const actor = 'owner'
    const pipeline = await records.run(
      'ws',
      {
        type: 'create',
        object: 'pipeline',
        body: { name: 'Продажи', stages: [{ name: 'Новые' }] },
      },
      ctx(actor),
    )
    expect(pipeline.kind).toBe('entity')
    const created =
      pipeline.kind === 'entity'
        ? (pipeline.body as { id: string; stages: Array<{ id: string }> })
        : null
    const native = await records.run(
      'ws',
      {
        type: 'create',
        object: 'deal',
        body: {
          name: 'Север',
          pipelineId: created?.id,
          stageId: created?.stages[0]?.id,
          ownerId: actor,
          currency: 'RUB',
          amountMinor: 100,
        },
      },
      ctx(actor),
    )
    expect(native.kind).toBe('entity')
    const dealId = native.kind === 'entity' ? (native.body as { id: string }).id : ''
    await applyAcceptedQuoteToDeal({
      crm,
      records,
      workspaceId: 'ws',
      actorId: actor,
      now: NOW,
      quoteId: 'cquote_3',
      dealRef: { type: 'deal', id: dealId },
      expectedAmountMinor: 8800,
      currency: 'RUB',
    })
    const after = await records.run('ws', { type: 'get', object: 'deal', id: dealId }, ctx(actor))
    expect(
      after.kind === 'entity' ? (after.body as { amountMinor: number }).amountMinor : null,
    ).toBe(8800)
    const stored = await crm.getRecord('ws', 'deal', dealId)
    expect(stored && stored.objectType === 'deal' ? stored.amountMinor : null).toBe(8800)
  })
})

describe('links made outside the cabinet', () => {
  it('shows the contact of an inbox deal and removes the link everywhere on delete', async () => {
    const crm = new MemoryCrmStore()
    const records = new CrmNativeRecordsStore(crm, new MemoryCabinetOverlay())
    await crm.insertRecord(
      {
        id: 'ct_1',
        workspaceId: 'ws',
        objectType: 'contact',
        ownerUserId: null,
        properties: {},
        tagIds: [],
        version: 1,
        createdAt: NOW,
        updatedAt: NOW,
        createdBy: 'system',
        updatedBy: null,
        deletedAt: null,
        firstName: 'Иван',
        lastName: 'Петров',
        email: null,
        phone: null,
        primaryCompanyId: null,
      } as never,
      [],
    )
    await crm.insertRecord(deal(null), [])
    await crm.insertAssociation(
      {
        id: 'asc_inbox',
        workspaceId: 'ws',
        fromType: 'deal',
        fromId: 'dl_1',
        toType: 'contact',
        toId: 'ct_1',
        label: null,
        createdAt: NOW,
        createdBy: null,
        deletedAt: null,
      },
      [],
    )
    const got = await records.run('ws', { type: 'get', object: 'deal', id: 'dl_1' }, ctx('owner'))
    const body = (got.kind === 'entity' ? got.body : null) as {
      contactId: string | null
      associations: Array<{ id: string; type: string; fromObject: string; toObject: string }>
    } | null
    expect(body?.contactId).toBe('ct_1')
    expect(body?.associations).toEqual([
      expect.objectContaining({
        id: 'asc_inbox',
        type: 'contact_deal',
        fromObject: 'contact',
        toObject: 'deal',
      }),
    ])
    const contact = await records.run(
      'ws',
      { type: 'get', object: 'contact', id: 'ct_1' },
      ctx('owner'),
    )
    expect(
      (contact.kind === 'entity' ? (contact.body as { associations: unknown[] }) : null)
        ?.associations,
    ).toHaveLength(1)

    await records.run('ws', { type: 'associate', op: 'delete', id: 'asc_inbox' }, ctx('owner'))
    expect(await crm.listWorkspaceAssociations('ws')).toEqual([])
    const after = await records.run(
      'ws',
      { type: 'get', object: 'contact', id: 'ct_1' },
      ctx('owner'),
    )
    expect(
      (after.kind === 'entity' ? (after.body as { associations: unknown[] }) : null)?.associations,
    ).toEqual([])
  })
})

describe('records at scale', () => {
  it('reads only what changed and leaves the stored document alone on a quiet read', async () => {
    const crm = new MemoryCrmStore()
    const overlay = new MemoryCabinetOverlay()
    let saves = 0
    const save = overlay.save.bind(overlay)
    overlay.save = async (workspaceId, state) => {
      saves++
      await save(workspaceId, state)
    }
    const records = new CrmNativeRecordsStore(crm, overlay)
    await crm.insertRecord(deal(null), [])
    const list = async () => {
      const result = await records.run(
        'ws',
        {
          type: 'list',
          object: 'deal',
          query: {
            limit: 25,
            cursor: null,
            sort: null,
            q: '',
            ownerId: null,
            pipelineId: null,
            stageId: null,
            companyId: null,
            contactId: null,
            tag: null,
            archived: null,
            deleted: false,
            viewId: null,
          },
        },
        ctx('owner'),
      )
      return (result.kind === 'list' ? (result.body as { items: Array<{ name: string }> }) : null)
        ?.items
    }
    expect((await list())?.map((row) => row.name)).toEqual(['Сделка'])
    expect(saves).toBe(1)
    expect(await list()).toHaveLength(1)
    expect(saves).toBe(1)

    // A change written straight to the CRM store (inbox, booking, sync) appears on the next read.
    await crm.updateRecord(
      { ...deal(5000), name: 'Сделка из чата', version: 2, updatedAt: '2026-10-23T12:05:00.000Z' },
      1,
      [],
    )
    expect((await list())?.map((row) => row.name)).toEqual(['Сделка из чата'])
    expect(saves).toBe(2)
  })
})
