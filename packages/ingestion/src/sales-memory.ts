import {
  pageSalesRecords,
  type SalesDocument,
  type SalesQuery,
  type SalesWriter,
} from '@aera/domain'

export function createMemorySales(rows: Map<string, SalesDocument>): SalesWriter {
  const snapshot = (record: SalesDocument): SalesDocument => structuredClone(record)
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
