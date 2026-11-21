import type { DrizzleMoyskladReadStore } from '@aera/db'

/**
 * Product facts for Ask AERA from the owner's MoySklad archive: catalog with prices,
 * current stock, and sales/returns per item from document line items.
 *
 * User decision 11.11.2026: the cabinet's own data (products, prices, stock, sales,
 * deals, clients, amounts) may be sent to the AI model to answer the owner's team.
 * Every number here is computed by AERA; the model only quotes it.
 */
export type AskProductFactsReader = Pick<
  DrizzleMoyskladReadStore,
  'openCollectionForAsk' | 'openPositionsForAsk'
>

type Raw = Record<string, unknown>

export type ProductCard = {
  id: string
  kind: 'product' | 'variant' | 'service' | 'bundle'
  name: string
  code: string | null
  article: string | null
  folder: string | null
  /** Minor units (kopecks). null = not set in the source. */
  salePrice: number | null
  buyPrice: number | null
  archived: boolean
}

export type StockRow = {
  id: string
  stock: number | null
  reserve: number | null
  inTransit: number | null
  /** Cost price per unit, minor units. */
  cost: number | null
}

export type SaleLine = {
  productId: string
  /** ISO time of the document. */
  at: string
  units: number
  /** Line revenue after discount, minor units. */
  revenue: number
  kind: 'sale' | 'return'
}

export type ProductFacts = {
  connectionId: string
  builtAt: string
  cards: ProductCard[]
  cardsTruncated: boolean
  stock: StockRow[] | null
  /** True if provider stock pages hit the bounded read cap; totals are partial. */
  stockTruncated?: boolean
  lines: SaleLine[]
  /** Sale/return documents in the window whose line items are not stored yet. */
  documentsWithoutLines: number
  documentsTruncated: boolean
  /** Collections not granted to the archive (cannot be read). */
  missing: string[]
}

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
const ENTITY_HREF = /\/entity\/(?:product|variant|service|bundle)\/([0-9a-f-]{36})/i

function obj(value: unknown): Raw | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null
}
function str(value: unknown, max = 200): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null
}
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Provider time is Moscow time without an offset ("2026-11-01 12:00:00.000"). */
export function moyskladMoment(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.\d+)?$/.exec(value.trim())
  if (!match) return null
  const ms = Date.parse(`${match[1]}T${match[2]}+03:00`)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

export function assortmentId(raw: unknown): string | null {
  const href = str(obj(obj(raw)?.['meta'])?.['href'], 512)
  const match = href ? ENTITY_HREF.exec(href) : null
  return match ? match[1]!.toLowerCase() : null
}

export function productCard(kind: ProductCard['kind'], raw: Raw): ProductCard | null {
  const id = str(raw['id'], 64)
  const name = str(raw['name'])
  if (!id || !UUID.test(id) || !name) return null
  const prices = Array.isArray(raw['salePrices']) ? raw['salePrices'] : []
  const firstPrice = prices.map((p) => num(obj(p)?.['value'])).find((v) => v !== null && v > 0)
  return {
    id: id.toLowerCase(),
    kind,
    name,
    code: str(raw['code'], 64),
    article: str(raw['article'], 64),
    folder: str(raw['pathName'], 200),
    salePrice: firstPrice ?? null,
    buyPrice: num(obj(raw['buyPrice'])?.['value']),
    archived: raw['archived'] === true,
  }
}

export function stockRow(raw: Raw): StockRow | null {
  const id = assortmentId(raw)
  if (!id) return null
  return {
    id,
    stock: num(raw['stock']),
    reserve: num(raw['reserve']),
    inTransit: num(raw['inTransit']),
    cost: num(raw['price']),
  }
}

export function saleLine(kind: SaleLine['kind'], at: string, raw: Raw): SaleLine | null {
  const productId = assortmentId(raw['assortment'])
  const units = num(raw['quantity'])
  const price = num(raw['price'])
  if (!productId || units === null || units <= 0 || units > 1_000_000 || price === null) return null
  const discount = num(raw['discount']) ?? 0
  const revenue = Math.round(units * price * (1 - Math.min(Math.max(discount, 0), 100) / 100))
  return { productId, at, units, revenue, kind }
}

const CARD_COLLECTIONS = ['product', 'variant', 'service', 'bundle'] as const
/** Shipments and retail receipts are sales; customer orders are not (they would double count). */
const SALE_DOCUMENTS = [
  ['demand', 'sale'],
  ['retaildemand', 'sale'],
  ['salesreturn', 'return'],
  ['retailsalesreturn', 'return'],
] as const

const MAX_CARDS = 20_000
const MAX_DOCUMENTS_SCANNED = 60_000
const MAX_DOCUMENTS_WITH_LINES = 6_000
export const PRODUCT_WINDOW_DAYS = 90

const cache = new Map<string, { at: number; facts: ProductFacts }>()
const CACHE_MS = 5 * 60_000

async function readAll(
  reader: AskProductFactsReader,
  identity: { workspaceId: string; connectionId: string },
  collection: string,
  at: string,
  max: number,
): Promise<{ rows: Array<{ id: string; value: Raw }>; truncated: boolean } | null> {
  const rows: Array<{ id: string; value: Raw }> = []
  let afterId: string | undefined
  while (rows.length < max) {
    const page = await reader.openCollectionForAsk({
      ...identity,
      collection,
      at,
      limit: Math.min(2000, max - rows.length),
      ...(afterId ? { afterId } : {}),
    })
    if (!page) return rows.length ? { rows, truncated: true } : null
    rows.push(...page.rows)
    if (!page.more || !page.rows.length) return { rows, truncated: false }
    afterId = page.rows[page.rows.length - 1]!.id
  }
  return { rows, truncated: true }
}

export async function loadProductFacts(input: {
  reader: AskProductFactsReader
  workspaceId: string
  connectionId: string
  at: Date
}): Promise<ProductFacts> {
  const key = input.workspaceId + '\u0000' + input.connectionId
  const hit = cache.get(key)
  if (hit && input.at.getTime() - hit.at < CACHE_MS && hit.at <= input.at.getTime())
    return hit.facts
  const at = input.at.toISOString()
  const identity = { workspaceId: input.workspaceId, connectionId: input.connectionId }
  const missing: string[] = []
  const cards: ProductCard[] = []
  let cardsTruncated = false
  for (const collection of CARD_COLLECTIONS) {
    const read = await readAll(input.reader, identity, collection, at, MAX_CARDS - cards.length)
    if (!read) {
      missing.push(collection)
      continue
    }
    cardsTruncated ||= read.truncated
    for (const row of read.rows) {
      const card = productCard(collection, row.value)
      if (card) cards.push(card)
    }
  }
  let stock: StockRow[] | null = null
  const stockRead = await readAll(input.reader, identity, 'stock', at, MAX_CARDS)
  if (stockRead) {
    stock = stockRead.rows.flatMap((row) => {
      const parsed = stockRow(row.value)
      return parsed ? [parsed] : []
    })
  } else missing.push('stock')

  const since = input.at.getTime() - PRODUCT_WINDOW_DAYS * 86_400_000
  const lines: SaleLine[] = []
  let documentsWithoutLines = 0
  let documentsTruncated = false
  let withLines = 0
  for (const [collection, kind] of SALE_DOCUMENTS) {
    const read = await readAll(input.reader, identity, collection, at, MAX_DOCUMENTS_SCANNED)
    if (!read) {
      missing.push(collection)
      continue
    }
    documentsTruncated ||= read.truncated
    const docs = read.rows
      .flatMap((row) => {
        if (row.value['applicable'] !== true) return []
        const moment = moyskladMoment(row.value['moment'])
        if (!moment) return []
        const ms = Date.parse(moment)
        return ms >= since && ms <= input.at.getTime() ? [{ id: row.id.toLowerCase(), moment }] : []
      })
      .sort((a, b) => b.moment.localeCompare(a.moment))
    const budget = Math.max(0, MAX_DOCUMENTS_WITH_LINES - withLines)
    if (docs.length > budget) documentsTruncated = true
    const selected = docs.slice(0, budget)
    withLines += selected.length
    const moments = new Map(selected.map((doc) => [doc.id, doc.moment]))
    const seen = new Set<string>()
    for (let i = 0; i < selected.length; i += 500) {
      const batch = selected.slice(i, i + 500).map((doc) => doc.id)
      const positions = await input.reader.openPositionsForAsk({
        ...identity,
        collection,
        documentIds: batch,
        at,
      })
      if (!positions) break
      for (const position of positions) {
        const moment = moments.get(position.documentId.toLowerCase())
        if (!moment) continue
        const line = saleLine(kind, moment, position.value)
        if (line) {
          lines.push(line)
          seen.add(position.documentId.toLowerCase())
        }
      }
    }
    documentsWithoutLines += selected.filter((doc) => !seen.has(doc.id)).length
  }
  const facts: ProductFacts = {
    connectionId: input.connectionId,
    builtAt: at,
    cards,
    cardsTruncated,
    stock,
    stockTruncated: stockRead?.truncated ?? false,
    lines,
    documentsWithoutLines,
    documentsTruncated,
    missing,
  }
  cache.set(key, { at: input.at.getTime(), facts })
  if (cache.size > 500) cache.delete(cache.keys().next().value!)
  return facts
}

/** Test hook. */
export function clearProductFactsCache(): void {
  cache.clear()
}

function rub(minor: number | null): string {
  if (minor === null) return '—'
  const value = minor / 100
  return (
    value
      .toLocaleString('ru-RU', { maximumFractionDigits: value >= 100 ? 0 : 2 })
      .replace(/[\u00a0\u202f]/g, ' ') + ' ₽'
  )
}
function qty(value: number | null): string {
  if (value === null) return '—'
  return Number.isInteger(value) ? String(value) : value.toFixed(3).replace(/\.?0+$/, '')
}

function words(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/ё/g, 'е')
        .split(/[^\p{L}\p{N}-]+/u)
        .filter((w) => w.length >= 3),
    ),
  ]
}

const STOP_WORDS = new Set(
  (
    'какой какая какие каких сколько много мало есть меня мои мой моих наш наши товар товары товаров ' +
    'остаток остатки остатков продаж продажи продано лучше всего самый самые склад складе складу ' +
    'мойсклад мойскладе цена цены стоит стоимость неделю неделя месяц месяца год году день дня ' +
    'покажи скажи список топ сейчас нужно надо закончится заканчивается закупить заказать что это ' +
    'для как где когда или про при они она оно которые который было будет есть all the and what how'
  ).split(' '),
)

type Agg = { units: number; revenue: number; returnedUnits: number; returned: number }

function aggregate(lines: SaleLine[], fromMs: number, toMs: number): Map<string, Agg> {
  const out = new Map<string, Agg>()
  for (const line of lines) {
    const ms = Date.parse(line.at)
    if (ms < fromMs || ms > toMs) continue
    const agg = out.get(line.productId) ?? { units: 0, revenue: 0, returnedUnits: 0, returned: 0 }
    if (line.kind === 'sale') {
      agg.units += line.units
      agg.revenue += line.revenue
    } else {
      agg.returnedUnits += line.units
      agg.returned += line.revenue
    }
    out.set(line.productId, agg)
  }
  return out
}

/** Compact text the model may quote. Bounded so one question costs a predictable prompt. */
export function productFactsText(facts: ProductFacts, question: string, at: Date): string {
  const now = at.getTime()
  const byId = new Map(facts.cards.map((card) => [card.id, card]))
  const stockById = new Map((facts.stock ?? []).map((row) => [row.id, row]))
  const label = (id: string) => {
    const card = byId.get(id)
    if (!card) return 'товар ' + id.slice(0, 8)
    return (
      card.name +
      (card.article ? ` (арт. ${card.article})` : card.code ? ` (код ${card.code})` : '')
    )
  }
  const stockText = (id: string) => {
    const row = stockById.get(id)
    if (!facts.stock) return ''
    if (!row || row.stock === null) return '; остаток: нет в отчёте об остатках'
    return (
      `; остаток сейчас: ${qty(row.stock)}` + (row.reserve ? `, в резерве ${qty(row.reserve)}` : '')
    )
  }
  const out: string[] = []
  out.push('', 'Products and stock (MoySklad archive in AERA):')
  const counts = { product: 0, variant: 0, service: 0, bundle: 0 }
  let archived = 0
  for (const card of facts.cards) {
    counts[card.kind] += 1
    if (card.archived) archived += 1
  }
  out.push(
    `Catalog cards: ${facts.cards.length} (products ${counts.product}, variants ${counts.variant}, services ${counts.service}, bundles ${counts.bundle}; archived ${archived})` +
      (facts.cardsTruncated ? '; catalog list is cut at the read limit' : '') +
      '.',
  )
  if (facts.stock) {
    const positive = facts.stock.filter((row) => (row.stock ?? 0) > 0)
    const units = positive.reduce((sum, row) => sum + (row.stock ?? 0), 0)
    const costValue = positive.reduce((sum, row) => sum + (row.stock ?? 0) * (row.cost ?? 0), 0)
    const saleValue = positive.reduce(
      (sum, row) => sum + (row.stock ?? 0) * (byId.get(row.id)?.salePrice ?? 0),
      0,
    )
    const zero = facts.stock.filter((row) => row.stock !== null && row.stock <= 0).length
    out.push(
      `Stock report: ${positive.length} items in stock, ${qty(Math.round(units * 1000) / 1000)} units in total; ${zero} items with zero or negative stock; stock value at cost ${rub(Math.round(costValue))}, at sale price ${rub(Math.round(saleValue))}.`,
    )
  } else out.push('Stock: not available (the stock report is not granted to the archive).')

  const windows = [7, 30, PRODUCT_WINDOW_DAYS] as const
  const aggs = new Map(
    windows.map((days) => [days, aggregate(facts.lines, now - days * 86_400_000, now)]),
  )
  const sales30 = aggs.get(30)!
  const sales90 = aggs.get(PRODUCT_WINDOW_DAYS)!
  for (const days of windows) {
    const agg = aggs.get(days)!
    let units = 0
    let revenue = 0
    let returned = 0
    for (const value of agg.values()) {
      units += value.units
      revenue += value.revenue
      returned += value.returned
    }
    out.push(
      `Sales by line items, last ${days} days (shipments + retail receipts): ${agg.size} different items, ${qty(Math.round(units * 1000) / 1000)} units, ${rub(revenue)}; returns ${rub(returned)}.`,
    )
  }
  const top = (agg: Map<string, Agg>, by: 'revenue' | 'units', n: number) =>
    [...agg.entries()]
      .filter(([, value]) => value[by] > 0)
      .sort((a, b) => b[1][by] - a[1][by] || a[0].localeCompare(b[0]))
      .slice(0, n)
  const list = (title: string, rows: Array<[string, Agg]>) => {
    if (!rows.length) return
    out.push(title)
    rows.forEach(([id, value], index) =>
      out.push(
        `${index + 1}. ${label(id)}: продано ${qty(Math.round(value.units * 1000) / 1000)} шт. на ${rub(value.revenue)}` +
          (value.returnedUnits ? `, возвраты ${qty(value.returnedUnits)} шт.` : '') +
          stockText(id),
      ),
    )
  }
  list('Top items by revenue, last 30 days:', top(sales30, 'revenue', 15))
  list('Top items by units, last 30 days:', top(sales30, 'units', 10))
  list('Top items by revenue, last 7 days:', top(aggs.get(7)!, 'revenue', 7))
  list(`Top items by revenue, last ${PRODUCT_WINDOW_DAYS} days:`, top(sales90, 'revenue', 10))
  const returnsTop = [...sales30.entries()]
    .filter(([, value]) => value.returnedUnits > 0)
    .sort((a, b) => b[1].returned - a[1].returned)
    .slice(0, 5)
  if (returnsTop.length) {
    out.push('Most returned items, last 30 days:')
    returnsTop.forEach(([id, value], index) =>
      out.push(
        `${index + 1}. ${label(id)}: возвращено ${qty(value.returnedUnits)} шт. на ${rub(value.returned)}`,
      ),
    )
  }

  if (facts.stock) {
    // Days of cover from the last 30 days of sales; only items that actually sell.
    const low = [...sales30.entries()]
      .filter(([, value]) => value.units > 0)
      .map(([id, value]) => {
        const left = stockById.get(id)?.stock ?? 0
        return {
          id,
          left,
          perDay: value.units / 30,
          cover: left <= 0 ? 0 : left / (value.units / 30),
        }
      })
      .filter((row) => row.cover < 14)
      .sort((a, b) => a.cover - b.cover || b.perDay - a.perDay)
      .slice(0, 15)
    if (low.length) {
      out.push('Running out (stock covers under 14 days of the last-30-day sales pace):')
      low.forEach((row, index) =>
        out.push(
          `${index + 1}. ${label(row.id)}: остаток ${qty(row.left)}, продаётся ~${qty(Math.round(row.perDay * 10) / 10)} шт./день, хватит примерно на ${Math.floor(row.cover)} дн.`,
        ),
      )
    }
    const dead = facts.stock
      .filter((row) => (row.stock ?? 0) > 0 && !sales90.has(row.id))
      .map((row) => ({ row, value: (row.stock ?? 0) * (row.cost ?? 0) }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 10)
    if (dead.length && facts.lines.length) {
      out.push(
        `In stock but not sold in the last ${PRODUCT_WINDOW_DAYS} days (largest stock value at cost first):`,
      )
      dead.forEach(({ row, value }, index) =>
        out.push(
          `${index + 1}. ${label(row.id)}: остаток ${qty(row.stock)}, по себестоимости ${rub(Math.round(value))}`,
        ),
      )
    }
  }

  // Items the question names: matched by name, article or code.
  const terms = words(question).filter((w) => !STOP_WORDS.has(w))
  if (terms.length) {
    const scored = facts.cards
      .map((card) => {
        const hay = `${card.name} ${card.article ?? ''} ${card.code ?? ''} ${card.folder ?? ''}`
          .toLowerCase()
          .replace(/ё/g, 'е')
        const hits = terms.filter((term) =>
          hay.includes(term.length > 5 ? term.slice(0, -2) : term),
        ).length
        return { card, hits }
      })
      .filter((row) => row.hits > 0)
      .sort(
        (a, b) =>
          b.hits - a.hits ||
          (sales30.get(b.card.id)?.revenue ?? 0) - (sales30.get(a.card.id)?.revenue ?? 0),
      )
    const shown = scored.slice(0, 20)
    if (shown.length) {
      out.push(
        `Catalog items matching the question (${scored.length} found, ${shown.length} shown):`,
      )
      for (const { card } of shown) {
        const s30 = sales30.get(card.id)
        const s90 = sales90.get(card.id)
        out.push(
          `- ${label(card.id)}` +
            (card.folder ? `, группа «${card.folder}»` : '') +
            `; цена продажи ${rub(card.salePrice)}` +
            (card.buyPrice ? `, закупочная ${rub(card.buyPrice)}` : '') +
            stockText(card.id) +
            `; продажи за 30 дн.: ${s30 ? `${qty(s30.units)} шт. на ${rub(s30.revenue)}` : '0'}` +
            `; за ${PRODUCT_WINDOW_DAYS} дн.: ${s90 ? `${qty(s90.units)} шт. на ${rub(s90.revenue)}` : '0'}` +
            (card.archived ? '; в архиве' : ''),
        )
      }
    }
  }

  const folders = new Map<string, number>()
  for (const [id, value] of sales30) {
    const folder = byId.get(id)?.folder ?? 'Без группы'
    folders.set(folder, (folders.get(folder) ?? 0) + value.revenue)
  }
  const topFolders = [...folders.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  if (topFolders.length > 1) {
    out.push('Revenue by product group, last 30 days:')
    topFolders.forEach(([folder, revenue]) => out.push(`- ${folder}: ${rub(revenue)}`))
  }

  if (facts.documentsWithoutLines > 0)
    out.push(
      `${facts.documentsWithoutLines} sale/return documents of the last ${PRODUCT_WINDOW_DAYS} days have no line items loaded yet; per-item sales may be understated until loading finishes.`,
    )
  if (facts.documentsTruncated)
    out.push(
      'Some older documents were beyond the read limit; per-item figures cover the most recent documents.',
    )
  if (facts.missing.length)
    out.push(
      `Not granted to the archive, so not used: ${facts.missing.join(', ')}. The owner can enable them in the MoySklad source settings.`,
    )
  return out.join('\n')
}

/** Questions where product facts are worth the prompt size. */
export function productQuestion(message: string): boolean {
  return /(?:товар|продук|ассортимент|каталог|артикул|sku|остат|склад|запас|закуп|продаж|продава|продал|выручк|возврат|позици|модификац|номенклатур|услуг|комплект|цен[аыуе]|стоимост|маржа|наценк|product|stock|inventory|item|sell|sold|sales|catalog)/iu.test(
    message,
  )
}
