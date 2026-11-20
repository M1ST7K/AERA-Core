import { createHash } from 'node:crypto'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import { fiscalEvidenceReceipts } from './schema'
import type { AeraDatabase } from './store'

const ORGANISATION = /^(?:\d{10}(?:\.\d{9})?|\d{12})$/
const KKM = /^\d{1,32}$/
const SOURCE_KEY = /^[a-f0-9]{64}$/
const ID = /^[a-f0-9]{64}$/
const MAX_BATCH = 2_000

export type FiscalEvidenceItemRow = {
  position: number
  name: string
  quantity: number
  priceMinor: number
  amountMinor: number
  vatRateCode: number | null
}

/** A sanitized fiscal document, structurally compatible with FirstOfdFiscalReader. */
export type FiscalEvidenceRowInput = {
  providerId: string
  fiscalDriveNumber: string
  fiscalDocumentNumber: number
  fiscalSign: string
  kkmRegId: string
  operation: 'sale' | 'sale_refund' | 'expense' | 'expense_refund'
  totalMinor: number
  cashRegisterLocalTime: string
  ofdReceivedAtUtc: string
  fnsFlcStatus: string | null
  fiscalValidity: 'accepted' | 'not_confirmed'
  itemsCoverage: 'provided' | 'not_available'
  items: FiscalEvidenceItemRow[] | null
  linkedPaymentId: null
}

export function firstOfdFiscalSourceKey(
  organisationKey: string,
  kkmRegId: string,
): string {
  if (!ORGANISATION.test(organisationKey) || !KKM.test(kkmRegId))
    throw new Error('INVALID_FISCAL_SCOPE')
  return createHash('sha256')
    .update(JSON.stringify(['first-ofd', organisationKey, kkmRegId]), 'utf8')
    .digest('hex')
}

/**
 * Tenant-bound fiscal evidence, not payment canonical rows.
 * No raw OFD objects, customer/cashier/marking PII or provider API keys.
 * Every query uses an exact workspace predicate; deletion revokes the data.
 */
export class DrizzleFiscalEvidenceStore {
  constructor(private readonly db: AeraDatabase) {}

  async upsertBatch(input: {
    workspaceId: string
    organisationKey: string
    kkmRegId: string
    receipts: readonly FiscalEvidenceRowInput[]
    importedAt: string
  }): Promise<{ sourceKey: string; stored: number }> {
    const sourceKey = firstOfdFiscalSourceKey(input.organisationKey, input.kkmRegId)
    if (!input.workspaceId || input.workspaceId.length > 80 ||
      !Array.isArray(input.receipts) || input.receipts.length > MAX_BATCH ||
      !Number.isFinite(Date.parse(input.importedAt)))
      throw new Error('INVALID_FISCAL_SCOPE')
    const seen = new Set<string>()
    for (const row of input.receipts) {
      if (row.kkmRegId !== input.kkmRegId ||
        !ID.test(row.providerId) || seen.has(row.providerId) ||
        !Number.isSafeInteger(row.totalMinor) || row.totalMinor < 0 ||
        !Number.isSafeInteger(row.fiscalDocumentNumber) || row.fiscalDocumentNumber < 0 ||
        !Array.isArray(row.items) && row.items !== null ||
        row.itemsCoverage !== (row.items === null ? 'not_available' : 'provided') ||
        row.linkedPaymentId !== null ||
        !Number.isFinite(Date.parse(row.ofdReceivedAtUtc)))
        throw new Error('INVALID_FISCAL_RECEIPT')
      if (row.items?.some((item, index) =>
        item.position !== index || !item.name || item.name.length > 250 ||
        !Number.isSafeInteger(item.amountMinor) || item.amountMinor < 0 ||
        !Number.isSafeInteger(item.priceMinor) || item.priceMinor < 0 ||
        !Number.isFinite(item.quantity) || item.quantity <= 0))
        throw new Error('INVALID_FISCAL_RECEIPT')
      seen.add(row.providerId)
    }
    if (!input.receipts.length) return { sourceKey, stored: 0 }
    const values = input.receipts.map((row) => ({
      workspaceId: input.workspaceId,
      sourceKey,
      providerId: row.providerId,
      kkmRegId: row.kkmRegId,
      fiscalDriveNumber: row.fiscalDriveNumber,
      fiscalDocumentNumber: row.fiscalDocumentNumber,
      fiscalSign: row.fiscalSign,
      operation: row.operation,
      totalMinor: row.totalMinor,
      cashRegisterLocalTime: row.cashRegisterLocalTime,
      ofdReceivedAtUtc: row.ofdReceivedAtUtc,
      fnsFlcStatus: row.fnsFlcStatus,
      fiscalValidity: row.fiscalValidity,
      itemsCoverage: row.itemsCoverage,
      items: row.items,
      importedAt: input.importedAt,
    }))
    // The fiscal identity, sum and basket are immutable; the FNS acceptance
    // status is NOT. A later OFD read can confirm or reject an earlier document.
    // Lock the existing row after insert conflict so concurrent owner reads
    // cannot race the status update. A changed amount with the same fiscal ID
    // is an integrity conflict, never an update to a "new payment".
    return this.db.transaction(async (tx) => {
      const inserted = await tx.insert(fiscalEvidenceReceipts)
        .values(values)
        .onConflictDoNothing()
        .returning({ providerId: fiscalEvidenceReceipts.providerId })
      const insertedIds = new Set(inserted.map((row) => row.providerId))
      const sameItems = (
        a: FiscalEvidenceItemRow[] | null,
        b: FiscalEvidenceItemRow[] | null,
      ) => JSON.stringify(a?.map((i) => [
        i.position, i.name, i.quantity, i.priceMinor, i.amountMinor, i.vatRateCode,
      ]) ?? null) === JSON.stringify(b?.map((i) => [
        i.position, i.name, i.quantity, i.priceMinor, i.amountMinor, i.vatRateCode,
      ]) ?? null)
      for (const row of input.receipts) {
        if (insertedIds.has(row.providerId)) continue
        const scope = and(
          eq(fiscalEvidenceReceipts.workspaceId, input.workspaceId),
          eq(fiscalEvidenceReceipts.sourceKey, sourceKey),
          eq(fiscalEvidenceReceipts.providerId, row.providerId),
        )
        const [previous] = await tx.select().from(fiscalEvidenceReceipts)
          .where(scope).for('update').limit(1)
        if (!previous ||
          previous.kkmRegId !== row.kkmRegId ||
          previous.fiscalDriveNumber !== row.fiscalDriveNumber ||
          previous.fiscalDocumentNumber !== row.fiscalDocumentNumber ||
          previous.fiscalSign !== row.fiscalSign ||
          previous.operation !== row.operation ||
          previous.totalMinor !== row.totalMinor ||
          previous.cashRegisterLocalTime !== row.cashRegisterLocalTime ||
          Date.parse(previous.ofdReceivedAtUtc) !== Date.parse(row.ofdReceivedAtUtc) ||
          previous.itemsCoverage !== row.itemsCoverage ||
          !sameItems(previous.items, row.items))
          throw new Error('FISCAL_IDENTITY_CONFLICT')
        if (previous.fnsFlcStatus !== row.fnsFlcStatus ||
          previous.fiscalValidity !== row.fiscalValidity) {
          await tx.update(fiscalEvidenceReceipts)
            .set({
              fnsFlcStatus: row.fnsFlcStatus,
              fiscalValidity: row.fiscalValidity,
              importedAt: input.importedAt,
            })
            .where(scope)
        }
      }
      return { sourceKey, stored: inserted.length }
    })
  }

  async list(input: {
    workspaceId: string
    sourceKey?: string
    limit?: number
    cursor?: string
  }) {
    if (!input.workspaceId || input.workspaceId.length > 80 ||
      input.sourceKey !== undefined && !SOURCE_KEY.test(input.sourceKey))
      throw new Error('INVALID_FISCAL_SCOPE')
    const limit = input.limit ?? 100
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('INVALID_FISCAL_SCOPE')
    let cursor: { at: string; id: string } | null = null
    if (input.cursor !== undefined) {
      if (!/^[A-Za-z0-9_-]{8,400}$/.test(input.cursor))
        throw new Error('INVALID_FISCAL_CURSOR')
      try {
        const value: unknown = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'))
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const row = value as Record<string, unknown>
          if (typeof row['at'] === 'string' && !Number.isNaN(Date.parse(row['at'])) &&
            typeof row['id'] === 'string' && ID.test(row['id'])) {
            cursor = { at: row['at'], id: row['id'] }
          }
        }
      } catch { /* invalid cursor never widens the query */ }
      if (!cursor) throw new Error('INVALID_FISCAL_CURSOR')
    }
    const rows = await this.db.select().from(fiscalEvidenceReceipts)
      .where(and(
        eq(fiscalEvidenceReceipts.workspaceId, input.workspaceId),
        ...(input.sourceKey ? [eq(fiscalEvidenceReceipts.sourceKey, input.sourceKey)] : []),
        ...(cursor ? [or(
          lt(fiscalEvidenceReceipts.ofdReceivedAtUtc, cursor.at),
          and(
            eq(fiscalEvidenceReceipts.ofdReceivedAtUtc, cursor.at),
            lt(fiscalEvidenceReceipts.providerId, cursor.id),
          ),
        )!] : []),
      ))
      .orderBy(desc(fiscalEvidenceReceipts.ofdReceivedAtUtc),
        desc(fiscalEvidenceReceipts.providerId))
      .limit(limit)
    const receipts = rows.map((row) => ({
      sourceKey: row.sourceKey,
      providerId: row.providerId,
      kkmRegId: row.kkmRegId,
      fiscalDriveNumber: row.fiscalDriveNumber,
      fiscalDocumentNumber: row.fiscalDocumentNumber,
      fiscalSign: row.fiscalSign,
      operation: row.operation,
      totalMinor: row.totalMinor,
      cashRegisterLocalTime: row.cashRegisterLocalTime,
      ofdReceivedAtUtc: row.ofdReceivedAtUtc,
      fnsFlcStatus: row.fnsFlcStatus,
      fiscalValidity: row.fiscalValidity,
      itemsCoverage: row.itemsCoverage,
      items: row.items,
      linkedPaymentId: null as null,
      importedAt: row.importedAt,
    }))
    const last = rows.at(-1)
    return {
      receipts,
      nextCursor: last && rows.length === limit
        ? Buffer.from(JSON.stringify({ at: last.ofdReceivedAtUtc, id: last.providerId }))
          .toString('base64url')
        : null,
      coverage: 'unverified_no_pagination' as const,
    }
  }

  async deleteSource(workspaceId: string, sourceKey: string): Promise<number> {
    if (!workspaceId || workspaceId.length > 80 || !SOURCE_KEY.test(sourceKey))
      throw new Error('INVALID_FISCAL_SCOPE')
    const removed = await this.db.delete(fiscalEvidenceReceipts)
      .where(and(
        eq(fiscalEvidenceReceipts.workspaceId, workspaceId),
        eq(fiscalEvidenceReceipts.sourceKey, sourceKey),
      )).returning({ providerId: fiscalEvidenceReceipts.providerId })
    return removed.length
  }
}
