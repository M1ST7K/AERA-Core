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
