import { describe, expect, it } from 'vitest'
import { createPgliteDb } from './index'
import { workspaces } from './schema'
import { DrizzleFiscalEvidenceStore, type FiscalEvidenceRowInput } from './fiscal-evidence-store'
import { createHash } from 'node:crypto'

const incoming = (serial: number) => ({
  providerId: createHash('sha256').update('fiscal:'+serial).digest('hex'),
  fiscalDriveNumber: '1231231231231231',
  fiscalDocumentNumber: serial,
  fiscalSign: String(serial),
  kkmRegId: '111112222233344',
  operation: 'sale' as const,
  totalMinor: 10_000,
  cashRegisterLocalTime: '2026-11-18T14:00:00',
  ofdReceivedAtUtc: '2026-11-18T12:00:00.000Z',
  fnsFlcStatus: 'OK',
  fiscalValidity: 'accepted' as const,
  itemsCoverage: 'provided' as const,
  items: [{
    position: 0, name: 'Товар', quantity: 1,
    priceMinor: 10_000, amountMinor: 10_000, vatRateCode: 6,
  }],
  linkedPaymentId: null as null,
})
const input = (
  workspaceId: string,
  receipts: FiscalEvidenceRowInput[] = [incoming(1), incoming(2)],
) => ({
  workspaceId,
  organisationKey: '1234567890.123456789',
  kkmRegId: '111112222233344',
  receipts,
  importedAt: '2026-11-20T09:00:00.000Z',
})

describe('fiscal evidence persistence is not a canonical payment ledger', () => {
  it('isolates tenants, preserves same-price receipts, is idempotent and supports exact deletion', async () => {
    const { db, close } = await createPgliteDb()
    try {
      await db.insert(workspaces).values([
        { id: 'fiscal_a', name: 'A', baseCurrency: 'RUB', timezone: 'UTC', locale: 'ru-RU' },
        { id: 'fiscal_b', name: 'B', baseCurrency: 'RUB', timezone: 'UTC', locale: 'ru-RU' },
      ])
      const store = new DrizzleFiscalEvidenceStore(db as never)
      const first = await store.upsertBatch(input('fiscal_a'))
      expect(first.stored).toBe(2)
      const duplicate = await store.upsertBatch(input('fiscal_a'))
      expect(duplicate.stored).toBe(0)

      const a = await store.list({ workspaceId: 'fiscal_a', limit: 1 })
      expect(a.receipts).toHaveLength(1)
      expect(a.nextCursor).toBeTruthy()
      expect(a.coverage).toBe('unverified_no_pagination')
      const second = await store.list({
        workspaceId: 'fiscal_a', limit: 1, cursor: a.nextCursor!,
      })
      expect(second.receipts).toHaveLength(1)
      expect(second.receipts[0]?.providerId).not.toBe(a.receipts[0]?.providerId)
      expect(second.receipts[0]?.totalMinor).toBe(a.receipts[0]?.totalMinor)
      expect(await store.list({ workspaceId: 'fiscal_b' })).toMatchObject({
        receipts: [], nextCursor: null,
      })
      expect(await store.deleteSource('fiscal_b', first.sourceKey)).toBe(0)
      expect((await store.list({ workspaceId: 'fiscal_a' })).receipts).toHaveLength(2)
      expect(await store.deleteSource('fiscal_a', first.sourceKey)).toBe(2)
      expect((await store.list({ workspaceId: 'fiscal_a' })).receipts).toHaveLength(0)
    } finally {
      await close()
    }
  })

  it('refreshes FNS acceptance or rejection without changing the fiscal receipt or counting a new sale', async () => {
    const { db, close } = await createPgliteDb()
    try {
      await db.insert(workspaces).values({
        id: 'fiscal_status', name: 'Status', baseCurrency: 'RUB',
        timezone: 'UTC', locale: 'ru-RU',
      })
      const store = new DrizzleFiscalEvidenceStore(db as never)
      const base = incoming(1)
      const pending = { ...base, fnsFlcStatus: 'WARNING',
        fiscalValidity: 'not_confirmed' as const }
      expect((await store.upsertBatch(input('fiscal_status', [pending]))).stored).toBe(1)
      expect((await store.list({ workspaceId: 'fiscal_status' })).receipts[0])
        .toMatchObject({ fiscalValidity: 'not_confirmed', totalMinor: 10_000 })

      const accepted = { ...base, fnsFlcStatus: 'OK', fiscalValidity: 'accepted' as const }
      expect((await store.upsertBatch(input('fiscal_status', [accepted]))).stored).toBe(0)
      expect((await store.list({ workspaceId: 'fiscal_status' })).receipts[0])
        .toMatchObject({ fiscalValidity: 'accepted', fnsFlcStatus: 'OK',
          totalMinor: 10_000, items: [{ name: 'Товар', amountMinor: 10_000 }] })

      expect((await store.upsertBatch(input('fiscal_status', [
        { ...base, fnsFlcStatus: 'ERROR', fiscalValidity: 'not_confirmed' },
      ]))).stored).toBe(0)
      expect((await store.list({ workspaceId: 'fiscal_status' })).receipts[0])
        .toMatchObject({ fiscalValidity: 'not_confirmed', fnsFlcStatus: 'ERROR' })

      await expect(store.upsertBatch(input('fiscal_status', [
        { ...base, totalMinor: 99_999 },
      ]))).rejects.toThrow('FISCAL_IDENTITY_CONFLICT')
      const after = await store.list({ workspaceId: 'fiscal_status' })
      expect(after.receipts).toHaveLength(1)
      expect(after.receipts[0]).toMatchObject({
        fiscalValidity: 'not_confirmed', totalMinor: 10_000,
      })
    } finally { await close() }
  })

  it('rejects untrusted provider payload and corrupt cursors before any write', async () => {
    const { db, close } = await createPgliteDb()
    try {
      await db.insert(workspaces).values({
        id: 'fiscal_safe', name: 'Safe', baseCurrency: 'RUB',
        timezone: 'UTC', locale: 'ru-RU',
      })
      const store = new DrizzleFiscalEvidenceStore(db as never)
      await expect(store.upsertBatch(input('fiscal_safe', [
        { ...incoming(1), linkedPaymentId: 'bank_payment' as never },
      ]))).rejects.toThrow('INVALID_FISCAL_RECEIPT')
      await expect(store.list({ workspaceId: 'fiscal_safe', cursor: 'not-a-valid-cursor' }))
        .rejects.toThrow('INVALID_FISCAL_CURSOR')
    } finally {
      await close()
    }
  })
})
