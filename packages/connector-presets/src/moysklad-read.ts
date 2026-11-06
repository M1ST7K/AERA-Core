/**
 * Fixed, read-only MoySklad JSON API 1.2 collection inventory.
 *
 * Unlike the canonical revenue connector, this catalog does NOT classify
 * expense/purchase/stock documents as payments/orders. Reading these records
 * on demand does not imply they have been durably imported or are available
 * to Ask AERA. No arbitrary URLs, HTTP methods, paths or query arguments.
 */
export const MOYSKLAD_READ_COLLECTIONS = {
  product: { path: '/entity/product', group: 'catalog' },
  variant: { path: '/entity/variant', group: 'catalog' },
  service: { path: '/entity/service', group: 'catalog' },
  bundle: { path: '/entity/bundle', group: 'catalog' },
  productfolder: { path: '/entity/productfolder', group: 'catalog' },
  assortment: { path: '/entity/assortment', group: 'catalog' },
  uom: { path: '/entity/uom', group: 'reference' },
  currency: { path: '/entity/currency', group: 'reference' },
  store: { path: '/entity/store', group: 'reference' },
  organization: { path: '/entity/organization', group: 'reference' },
  counterparty: { path: '/entity/counterparty', group: 'reference' },
  contract: { path: '/entity/contract', group: 'reference' },
  project: { path: '/entity/project', group: 'reference' },
  customerorder: { path: '/entity/customerorder', group: 'document' },
  purchaseorder: { path: '/entity/purchaseorder', group: 'document' },
  demand: { path: '/entity/demand', group: 'document' },
  supply: { path: '/entity/supply', group: 'document' },
  invoiceout: { path: '/entity/invoiceout', group: 'document' },
  invoicein: { path: '/entity/invoicein', group: 'document' },
  paymentin: { path: '/entity/paymentin', group: 'finance' },
  paymentout: { path: '/entity/paymentout', group: 'finance' },
  cashin: { path: '/entity/cashin', group: 'finance' },
  cashout: { path: '/entity/cashout', group: 'finance' },
  salesreturn: { path: '/entity/salesreturn', group: 'document' },
  purchasereturn: { path: '/entity/purchasereturn', group: 'document' },
  retaildemand: { path: '/entity/retaildemand', group: 'document' },
  retailsalesreturn: { path: '/entity/retailsalesreturn', group: 'document' },
  retailshift: { path: '/entity/retailshift', group: 'document' },
  retailstore: { path: '/entity/retailstore', group: 'reference' },
  retaildrawercashin: { path: '/entity/retaildrawercashin', group: 'finance' },
  retaildrawercashout: { path: '/entity/retaildrawercashout', group: 'finance' },
  move: { path: '/entity/move', group: 'document' },
  enter: { path: '/entity/enter', group: 'document' },
  loss: { path: '/entity/loss', group: 'document' },
  inventory: { path: '/entity/inventory', group: 'document' },
  pricelist: { path: '/entity/pricelist', group: 'document' },
  facturein: { path: '/entity/facturein', group: 'document' },
  factureout: { path: '/entity/factureout', group: 'document' },
  internalorder: { path: '/entity/internalorder', group: 'document' },
  commissionreportin: { path: '/entity/commissionreportin', group: 'document' },
  commissionreportout: { path: '/entity/commissionreportout', group: 'document' },
  prepayment: { path: '/entity/prepayment', group: 'finance' },
  prepaymentreturn: { path: '/entity/prepaymentreturn', group: 'finance' },
  processingorder: { path: '/entity/processingorder', group: 'document' },
  stock: { path: '/report/stock/all', group: 'report' },
} as const

export type MoySkladReadCollection = keyof typeof MOYSKLAD_READ_COLLECTIONS

const POSITION_DOCUMENTS = new Set<MoySkladReadCollection>([
  'customerorder', 'purchaseorder', 'demand', 'supply', 'invoiceout', 'invoicein',
  'salesreturn', 'purchasereturn', 'retaildemand', 'retailsalesreturn',
  'move', 'enter', 'loss', 'inventory', 'pricelist',
  'internalorder', 'commissionreportin', 'commissionreportout', 'processingorder',
])

const MOYSKLAD_DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function moyskladCollection(value: string) {
  return Object.hasOwn(MOYSKLAD_READ_COLLECTIONS, value)
    ? { key: value as MoySkladReadCollection, ...MOYSKLAD_READ_COLLECTIONS[value as MoySkladReadCollection] }
    : null
}

export function moyskladPositionsPath(collection: string, documentId: string): string | null {
  const target = moyskladCollection(collection)
  return target && POSITION_DOCUMENTS.has(target.key) && MOYSKLAD_DOCUMENT_ID.test(documentId)
    ? `${target.path}/${documentId}/positions`
    : null
}

export const MOYSKLAD_READER_LIMIT = 100

/**
 * The paginated /report/stock/all rows may have no top-level id. They identify
 * assortment through a UUID or through the related entity meta.href. Only
 * trusted MoySklad assortment UUIDs are valid durable keys. Never use arbitrary
 * hrefs, row text, display names or monetary totals as identifiers.
 */
const STOCK_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STOCK_HREF = /^\/api\/remap\/1\.2\/entity\/(?:product|service|variant|bundle)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

export function normalizeMoyskladArchiveRow(
  collection: string, input: unknown,
): { id: string; value: Record<string, unknown> } | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const raw = input as Record<string, unknown>
  if (collection !== 'stock') {
    const id = raw['id']
    return typeof id === 'string' && id.length > 0 && id.length <= 256
      ? { id, value: raw } : null
  }
  let id = raw['assortmentId']
  if (typeof id !== 'string' || !STOCK_UUID.test(id)) {
    const meta = raw['meta']
    const href = meta && typeof meta === 'object' && !Array.isArray(meta)
      ? (meta as Record<string, unknown>)['href'] : null
    if (typeof href !== 'string' || href.length > 512) return null
    try {
      const link = new URL(href)
      if (link.origin !== 'https://api.moysklad.ru' ||
          link.username || link.password || link.hash) return null
      id = STOCK_HREF.exec(link.pathname)?.[1] ?? null
    } catch { return null }
  }
  if (typeof id !== 'string' || !STOCK_UUID.test(id)) return null
  return { id: id.toLowerCase(), value: { ...raw, id: id.toLowerCase() } }
}
