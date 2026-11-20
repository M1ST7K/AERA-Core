import { createHash } from 'node:crypto'
import { and, desc, eq } from 'drizzle-orm'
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
    await this.db.insert(fiscalEvidenceReceipts)
      .values(values)
      .onConflictDoUpdate({
        target: [
          fiscalEvidenceReceipts.workspaceId,
          fiscalEvidenceReceipts.sourceKey,
          fiscalEvidenceReceipts.providerId,
        ],
        set: {
          fiscalValidity: fiscalEvidenceReceipts.fiscalValidity,
          // Existing fiscal identity must never be overwritten with a different
          // receipt amount or basket; preserve the first attested snapshot.
          importedAt: input.importedAt,
        },
      })
    return { sourceKey, stored: values.length }
  }

  async list(input: {
    workspaceId: string
    sourceKey?: string
    limit?: number
  }) {
    if (!input.workspaceId || input.workspaceId.length > 80 ||
      input.sourceKey !== undefined && !SOURCE_KEY.test(input.sourceKey))
      throw new Error('INVALID_FISCAL_SCOPE')
    const limit = input.limit ?? 100
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new Error('INVALID_FISCAL_SCOPE')
    const rows = await this.db.select().from(fiscalEvidenceReceipts)
      .where(and(
        eq(fiscalEvidenceReceipts.workspaceId, input.workspaceId),
        ...(input.sourceKey ? [eq(fiscalEvidenceReceipts.sourceKey, input.sourceKey)] : []),
      ))
      .orderBy(desc(fiscalEvidenceReceipts.ofdReceivedAtUtc),
        desc(fiscalEvidenceReceipts.providerId))
      .limit(limit)
    return rows.map((row) => ({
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
