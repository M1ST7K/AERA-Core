import { randomUUID } from 'node:crypto'
import type { CrmStore, NativeRecordsStore } from '@aera/db'
import { NativeRecordFailure, type NativeCommandContext, type TypedRef } from '@aera/domain'

/**
 * An accepted quote names one deal and one expected amount. That amount is written onto the deal
 * in whichever record store actually holds the id. A missing deal is left alone. Null stays null.
 */
export async function applyAcceptedQuoteToDeal(input: {
  crm: CrmStore
  records: NativeRecordsStore
  workspaceId: string
  actorId: string
  now: string
  quoteId: string
  dealRef: TypedRef | null
  expectedAmountMinor: number | null
  currency: string
}): Promise<void> {
  if (input.dealRef?.type !== 'deal' || input.expectedAmountMinor === null) return
  const amountMinor = input.expectedAmountMinor
  const currency = input.currency
  await writeCrmDeal(input.crm, input, amountMinor, currency)
  await writeNativeDeal(input.records, input, amountMinor, currency)
}

async function writeCrmDeal(
  crm: CrmStore,
  input: {
    workspaceId: string
    actorId: string
    now: string
    quoteId: string
    dealRef: TypedRef | null
  },
  amountMinor: number,
  currency: string,
) {
  const dealId = input.dealRef?.id
  if (!dealId) return
  const current = await crm.getRecord(input.workspaceId, 'deal', dealId)
  if (!current || current.objectType !== 'deal' || current.deletedAt) return
  if (current.amountMinor === amountMinor && current.currency === currency) return
  const next = {
    ...current,
    amountMinor,
    currency,
    amountSource: 'manual' as const,
    version: current.version + 1,
    updatedAt: input.now,
    updatedBy: input.actorId,
  }
  await crm.updateRecord(next, current.version, [
    {
      id: `cae_${randomUUID()}`,
      workspaceId: input.workspaceId,
      at: input.now,
      actorId: input.actorId,
      origin: 'system',
      correlationId: input.quoteId,
      action: 'deal.amount_from_quote',
      objectType: 'deal',
      objectId: dealId,
      before: { amountMinor: current.amountMinor, currency: current.currency },
      after: { amountMinor, currency, quoteId: input.quoteId },
    },
  ])
}

async function writeNativeDeal(
  records: NativeRecordsStore,
  input: {
    workspaceId: string
    actorId: string
    now: string
    quoteId: string
    dealRef: TypedRef | null
  },
  amountMinor: number,
  currency: string,
) {
  const dealId = input.dealRef?.id
  if (!dealId) return
  const ctx: NativeCommandContext = {
    now: input.now,
    actorId: input.actorId,
    origin: 'system',
    confirmed: true,
    correlationId: input.quoteId,
    idempotencyKey: null,
    route: 'POST /commerce/quotes/acceptance',
    bodyHash: input.quoteId,
    activeMemberIds: [input.actorId],
    allocateId: (prefix) => `${prefix}_${randomUUID()}`,
  }
  try {
    const got = await records.run(
      input.workspaceId,
      { type: 'get', object: 'deal', id: dealId },
      ctx,
    )
    if (got.kind !== 'entity' || !got.body || typeof got.body !== 'object') return
    const body = got.body as { version?: unknown; amountMinor?: unknown; currency?: unknown }
    if (!Number.isInteger(body.version)) return
    if (body.amountMinor === amountMinor && body.currency === currency) return
    await records.run(
      input.workspaceId,
      {
        type: 'update',
        object: 'deal',
        id: dealId,
        body: { version: body.version, amountMinor, currency },
      },
      ctx,
    )
  } catch (error) {
    if (error instanceof NativeRecordFailure) return
    throw error
  }
}
