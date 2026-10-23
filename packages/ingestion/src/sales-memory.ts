import {
  canonicalizeSalesRecord,
  pageSalesRecords,
  type SalesQuery,
  type SalesRecord,
  type SalesWriter,
} from '@aera/domain'

export function createMemorySales(rows: Map<string, SalesRecord>): SalesWriter {
  const snapshot = (record: SalesRecord): SalesRecord =>
    structuredClone(canonicalizeSalesRecord(record))
  return {
    async get(id) {
      const row = rows.get(id)
      return row ? snapshot(row) : null
    },
    async insert(record) {
      if (rows.has(record.id)) throw new Error('SALES_EXISTS')
      rows.set(record.id, snapshot(record))
    },
    async replace(record) {
      if (!rows.has(record.id)) throw new Error('SALES_MISSING')
      rows.set(record.id, snapshot(record))
    },
    async query(query: SalesQuery) {
      return pageSalesRecords([...rows.values()], query)
    },
  }
}
