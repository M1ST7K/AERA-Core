/**
 * Strict privacy-minimised MoySklad retail unit projection.
 *
 * Called only inside the encrypted archive store after active owner consent.
 * No source documents, names, customer fields, prices or credentials may leave
 * that boundary. Retail demands and retail sales returns are the ONLY
 * supported fact kinds; orders/invoices must not be counted again as sales.
 */
export type RetailDocumentKind = 'retaildemand' | 'retailsalesreturn'
export type RetailDocumentFact = { id: string; kind: RetailDocumentKind }
export type RetailPositionFact = {
  documentId: string
  kind: RetailDocumentKind
  /** Provider-native position UUID, unique within a document. */
  positionId: string
  productId: string
  units: number
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const ASSORTMENT_PATH =
  /^\/api\/remap\/1\.2\/entity\/(?:product|variant|service|bundle)\/([a-f0-9-]{36})$/i

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** A document counts only when explicitly posted, never merely created. */
export function retailDocumentFact(
  kind: RetailDocumentKind,
  id: string,
  raw: unknown,
): RetailDocumentFact | null {
  const value = object(raw)
  return UUID.test(id) && value?.['id'] === id && value['applicable'] === true
    ? { id: id.toLowerCase(), kind }
    : null
}

/**
 * Only MoySklad-owned product/variant/service/bundle UUID references count.
 * Never use provider display names, free-text labels or arbitrary hrefs.
 */
export function retailPositionFact(
  document: RetailDocumentFact,
  raw: unknown,
): RetailPositionFact | null {
  const value = object(raw)
  const positionId = value?.['id']
  if (typeof positionId !== 'string' || !UUID.test(positionId)) return null
  const units = value?.['quantity']
  if (typeof units !== 'number' || !Number.isFinite(units) || units <= 0 || units > 1_000_000)
    return null
  // Decimal quantities like 1.005 are represented imprecisely by IEEE-754:
  // 1.005 * 1000 can be 1004.9999999999999. Use a tight tolerance, but
  // reject values genuinely finer than 0.001 to avoid hidden rounding.
  const scaled = units * 1000
  const milliUnits = Math.round(scaled)
  if (Math.abs(scaled - milliUnits) > 1e-7) return null
  const assortment = object(value?.['assortment'])
  const meta = object(assortment?.['meta'])
  const href = meta?.['href']
  if (typeof href !== 'string' || href.length > 300) return null
  let identifier: string | null = null
  try {
    const parsed = new URL(href)
    const match = ASSORTMENT_PATH.exec(parsed.pathname)
    if (
      parsed.origin === 'https://api.moysklad.ru' &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash &&
      match &&
      UUID.test(match[1]!)
    )
      identifier = match[1]!.toLowerCase()
  } catch {
    return null
  }
  return identifier
    ? {
        documentId: document.id,
        kind: document.kind,
        positionId: positionId.toLowerCase(),
        productId: identifier,
        units: milliUnits / 1000,
      }
    : null
}

export type RetailSalesPreview = {
  state: 'partial' | 'unavailable'
  complete: false
  source: 'encrypted_moysklad_archive'
  periodVerified: false
  returnsVerified: false
  salesDocuments: number
  returnDocuments: number
  positionsRead: number
  rejectedPositions: number
  truncated: boolean
  items: Array<{
    productId: string
    observedSoldUnits: number
    observedReturnedUnits: number
    observedNetUnits: number
  }>
}

/**
 * A sampling projection, NOT an all-sales leaderboard. A full provider pass,
 * returns reconciliation, document timestamps/time zone and SKU variants
 * require independent acceptance. Output intentionally contains no PII.
 */
export function summarizeRetailPreview(input: {
  documents: readonly RetailDocumentFact[]
  positions: readonly RetailPositionFact[]
  rejectedPositions: number
  truncated: boolean
}): RetailSalesPreview {
  const active = new Set(input.documents.map((document) => document.kind + ':' + document.id))
  const byProduct = new Map<string, { sold: number; returned: number }>()
  let included = 0
  let duplicatePositions = 0
  const seen = new Set<string>()
  for (const item of input.positions) {
    if (!active.has(item.kind + ':' + item.documentId)) continue
    const key = item.kind + ':' + item.documentId + ':' + item.positionId
    if (seen.has(key)) {
      duplicatePositions += 1
      continue
    }
    seen.add(key)
    const counts = byProduct.get(item.productId) ?? { sold: 0, returned: 0 }
    if (item.kind === 'retaildemand') counts.sold += item.units
    else counts.returned += item.units
    byProduct.set(item.productId, counts)
    included += 1
  }
  const items = [...byProduct.entries()]
    .map(([productId, count]) => ({
      productId,
      observedSoldUnits: Number(count.sold.toFixed(3)),
      observedReturnedUnits: Number(count.returned.toFixed(3)),
      observedNetUnits: Number((count.sold - count.returned).toFixed(3)),
    }))
    .sort(
      (a, b) => b.observedNetUnits - a.observedNetUnits || a.productId.localeCompare(b.productId),
    )
    .slice(0, 10)
  return {
    state: included > 0 ? 'partial' : 'unavailable',
    complete: false,
    source: 'encrypted_moysklad_archive',
    periodVerified: false,
    returnsVerified: false,
    salesDocuments: input.documents.filter((document) => document.kind === 'retaildemand').length,
    returnDocuments: input.documents.filter((document) => document.kind === 'retailsalesreturn')
      .length,
    positionsRead: included,
    rejectedPositions: input.rejectedPositions + duplicatePositions,
    truncated: input.truncated,
    items,
  }
}
