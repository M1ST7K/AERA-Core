import { describe, expect, it, vi } from 'vitest'
import { MAX_METRIC_ROWS, metricRows, metricValues, type CatalogMetric, type ValueContext } from './metric-catalog'

const period = { from: '2026-11-10T00:00:00.000Z', to: '2026-11-20T00:00:00.000Z' }
const comparison = { from: '2026-11-01T00:00:00.000Z', to: period.from }

const metric = (family: 'source' | 'crm', measure: string, options: {
  connectionId?: string
  unit?: 'count' | 'money' | 'ratio'
  currency?: string
  owner?: string
  pipeline?: string
} = {}): CatalogMetric => ({
  id: family === 'crm' ? `crm.${measure}` : `s.${options.connectionId}.${measure}`,
  family,
  measure: family === 'crm' ? `crm.${measure}` : measure,
  group: 'money',
  unit: options.unit ?? 'count',
  currency: options.currency ?? null,
  aggregation: 'sum',
  periodic: true,
  connectionId: options.connectionId ?? null,
  sourceName: null,
  providerKey: null,
  series: family === 'source',
  rows: true,
  availability: 'ready',
  reason: null,
  lastSyncAt: null,
  trust: 'OBSERVED',
  ...(options.owner || options.pipeline ? { filter: {
    ...(options.owner ? { ownerUserId: options.owner } : {}),
    ...(options.pipeline ? { pipelineId: options.pipeline } : {}),
  } } : {}),
})

const context = (extra: Partial<ValueContext> = {}): ValueContext => ({
  workspace: { id: 'workspace_one', baseCurrency: 'RUB', timezone: 'UTC' },
  records: [],
  analysis: null,
  crm: null,
  products: [],
  period,
  comparison,
  now: new Date('2026-11-20T12:00:00.000Z'),
  ...extra,
} as ValueContext)

const payment = (id: string, connectionId: string, at: string, direction: string, value: number, currency: string, deleted = false) => ({
  id, connectionId, occurredAt: at, canonicalType: 'payment', deleted,
  attributes: { direction, amount: { amountMinor: value, currency } },
})

describe('metric-specific evidence for unknown versus zero', () => {
  it('does not treat older USD/other operation records as evidence that a RUB field has begun', async () => {
    const records = [
      payment('old_usd', 'source_a', '2026-11-02T10:00:00.000Z', 'incoming', 400, 'USD'),
      payment('old_rub_refund', 'source_a', '2026-11-03T10:00:00.000Z', 'refund', 80, 'RUB'),
      payment('new_rub', 'source_a', '2026-11-15T10:00:00.000Z', 'incoming', 250, 'RUB'),
    ]
    const metrics = [
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'USD' }),
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'EUR' }),
      metric('source', 'payment.amount.refund', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
      metric('source', 'payment.amount.refund', { connectionId: 'source_a', unit: 'money', currency: 'USD' }),
    ]
    const values = await metricValues(context({ records: records as ValueContext['records'] }), metrics, { series: true })
    expect(values.map((row) => row.value)).toEqual([250, 0, null, 0, null])
    expect(values.map((row) => row.comparison)).toEqual([null, 400, null, 80, null])
    expect(values.map((row) => row.basis)).toEqual([1, 0, 0, 0, 0])
    expect(values[0]?.series).toMatchObject([{ value: 250 }])
    expect(values[2]).toMatchObject({ value: null, comparison: null, availability: 'no_data' })
    expect(values[4]).toMatchObject({ value: null, comparison: null, availability: 'no_data' })
  })

  it('keeps an observed true zero, and returns unknown in periods before the first matching fact', async () => {
    const source = [
      payment('first_zero', 'source_a', '2026-11-12T08:00:00.000Z', 'incoming', 0, 'RUB'),
      payment('before', 'source_b', '2026-11-02T00:00:00.000Z', 'incoming', 900, 'RUB'),
    ]
    const [value] = await metricValues(context({ records: source as ValueContext['records'] }), [
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
    ], { series: true })
    expect(value).toMatchObject({ value: 0, basis: 1, comparison: null, availability: 'ready' })
    expect(value?.series?.reduce((sum, day) => sum + day.value, 0)).toBe(0)
  })
})

describe('request-local metric indexing', () => {
  it('keeps source IDs, payment directions, currencies, deleted rows, comparisons, unknown and daily series separate', async () => {
    const records = [
      payment('a_rub', 'source_a', '2026-11-13T12:00:00.000Z', 'incoming', 10_000, 'RUB'),
      payment('a_usd', 'source_a', '2026-11-13T14:00:00.000Z', 'incoming', 6_000, 'USD'),
      payment('a_refund', 'source_a', '2026-11-04T10:00:00.000Z', 'refund', 1_000, 'RUB'),
      payment('b_rub', 'source_b', '2026-11-14T12:00:00.000Z', 'incoming', 7_000, 'RUB'),
      payment('deleted', 'source_a', '2026-11-15T12:00:00.000Z', 'incoming', 900_000, 'RUB', true),
    ]
    const metrics = [
      metric('source', 'records.payment', { connectionId: 'source_a' }),
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'USD' }),
      metric('source', 'payment.amount.refund', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
      metric('source', 'payment.amount.incoming', { connectionId: 'source_b', unit: 'money', currency: 'RUB' }),
      metric('source', 'records.payment', { connectionId: 'source_absent' }),
    ]
    const values = await metricValues(context({ records: records as ValueContext['records'] }), metrics, { series: true })
    expect(values.map((row) => row.value)).toEqual([2, 10_000, 6_000, 0, 7_000, null])
    // A source's first record is inside comparison; an unmatched currency before first read is unknown, not 0.
    expect(values.map((row) => row.comparison)).toEqual([1, null, null, 1_000, null, null])
    expect(values[1]?.series?.map((row) => row.value)).toEqual([10_000])
    expect(values[2]?.series?.map((row) => row.value)).toEqual([6_000])
    expect(values[3]?.series).toEqual([])
    expect(values[5]?.availability).toBe('no_data')
    expect(values[5]?.reason).toBe('NO_DATA_IN_PERIOD')
  })

  it('shares CRM stage and aggregate queries only for identical workspace/owner/period; filters pipelines after the read', async () => {
    const listStages = vi.fn(async () => [
      { id: 'stage_open_a', kind: 'open', pipelineId: 'pipeline_a' },
      { id: 'stage_open_b', kind: 'open', pipelineId: 'pipeline_b' },
      { id: 'stage_won', kind: 'won', pipelineId: 'pipeline_a' },
      { id: 'stage_lost', kind: 'lost', pipelineId: 'pipeline_a' },
    ])
    const dealTotals = vi.fn(async (_workspaceId: string, options: { ownerUserIds?: string[] }) => [
      { stageId: 'stage_open_a', count: options.ownerUserIds ? 1 : 3, amountMinor: options.ownerUserIds ? 200 : 1_200 },
      { stageId: 'stage_open_b', count: 2, amountMinor: 500 },
    ])
    const dealPeriodTotals = vi.fn(async (_workspaceId: string, options: { from: string; ownerUserIds?: string[] }) => [
      { stageId: 'stage_won', created: 3, closed: options.ownerUserIds ? 1 : 2,
        closedAmountMinor: options.ownerUserIds ? 100 : 1_000, closedAmountUnknown: 0, cycleDaysSum: 2, cycleCount: 1 },
      { stageId: 'stage_lost', created: 1, closed: 1,
        closedAmountMinor: 0, closedAmountUnknown: 0, cycleDaysSum: 1, cycleCount: 1 },
    ])
    const ctx = context({ crm: { listStages, dealTotals, dealPeriodTotals } as unknown as ValueContext['crm'] })
    const metrics = [
      metric('crm', 'open_deals'),
      metric('crm', 'open_amount', { unit: 'money', currency: 'RUB' }),
      metric('crm', 'won_deals'),
      metric('crm', 'won_amount', { unit: 'money', currency: 'RUB' }),
      metric('crm', 'win_rate', { unit: 'ratio' }),
      metric('crm', 'open_deals', { pipeline: 'pipeline_a' }),
      metric('crm', 'open_deals', { owner: 'user_one' }),
      metric('crm', 'won_deals', { owner: 'user_one' }),
    ]
    const values = await metricValues(ctx, metrics, { series: false })
    expect(values.map((row) => row.value)).toEqual([5, 1_700, 2, 1_000, 2 / 3, 3, 3, 1])
    expect(listStages).toHaveBeenCalledTimes(1)
    expect(dealTotals).toHaveBeenCalledTimes(2)
    expect(dealPeriodTotals).toHaveBeenCalledTimes(4)
    expect(dealTotals.mock.calls[1]?.[1]).toMatchObject({ ownerUserIds: ['user_one'] })
    expect(dealPeriodTotals.mock.calls.slice(2).map((row) => row[1]?.ownerUserIds)).toEqual([['user_one'], ['user_one']])

    // Repeating the entire request must start from fresh scoped reads, never cache across actors.
    await metricValues(ctx, metrics, { series: false })
    expect(listStages).toHaveBeenCalledTimes(2)
    expect(dealTotals).toHaveBeenCalledTimes(4)
    expect(dealPeriodTotals).toHaveBeenCalledTimes(8)
  })
})

describe('catalog row cap correctness', () => {
  const sourceMetric = metric('source', 'records.payment', { connectionId: 'source_a' })
  const productMetric: CatalogMetric = {
    ...metric('source', 'records.payment', { connectionId: 'source_a' }),
    id: 'p.source_a.stock_units', family: 'products', measure: 'products.stock_units', unit: 'units',
  }
  const sourceRecords = (count: number) => Array.from({ length: count }, (_, i) =>
    payment('p_' + i, 'source_a', new Date(Date.parse('2026-11-12T00:00:00.000Z') + i * 1_000).toISOString(),
      'incoming', 1, 'RUB'))

  it('reports exactly 2000 source matches as complete, but the 2001st makes them truncated', async () => {
    for (const count of [MAX_METRIC_ROWS - 1, MAX_METRIC_ROWS, MAX_METRIC_ROWS + 1]) {
      const records = sourceRecords(count) as ValueContext['records']
      const result = await metricRows(context({ records }), sourceMetric)
      expect(result.rows).toHaveLength(Math.min(count, MAX_METRIC_ROWS))
      expect(result.truncated).toBe(count > MAX_METRIC_ROWS)
    }
  })

  const productFacts = (count: number, cardsTruncated = false) => ({
    connectionId: 'source_a',
    cards: Array.from({ length: count }, (_, i) => ({
      id: 'product_' + i, name: 'Product ' + i, archived: false,
      article: null, code: null, folder: null, salePrice: null,
    })),
    stock: Array.from({ length: count }, (_, i) => ({
      id: 'product_' + i, stock: i, reserve: 0, cost: 5,
    })),
    lines: [], cardsTruncated,
  }) as unknown as ValueContext['products'][number]

  it('selects the highest valued 2000 products and sorts before returning a truncated list', async () => {
    for (const count of [MAX_METRIC_ROWS - 1, MAX_METRIC_ROWS, MAX_METRIC_ROWS + 1]) {
      const result = await metricRows(context({ products: [productFacts(count)] }), productMetric)
      expect(result.rows).toHaveLength(Math.min(count, MAX_METRIC_ROWS))
      expect(result.truncated).toBe(count > MAX_METRIC_ROWS)
      expect(result.rows[0]?.value).toBe(count - 1)
      expect(result.rows.at(-1)?.value).toBe(Math.max(0, count - MAX_METRIC_ROWS))
      expect(result.rows.every((row, i, rows) => i === 0 || (rows[i - 1]!.value ?? -Infinity) >= (row.value ?? -Infinity))).toBe(true)
    }
  })

  it('preserves earlier equal-ranked product cards and honors upstream archive truncation', async () => {
    const original = productFacts(MAX_METRIC_ROWS + 1)
    const facts = { ...original, stock: (original.stock ?? []).map((item, i) =>
      ({ ...item, stock: i < 2 ? 100_000 : i })) }
    const result = await metricRows(context({ products: [facts] }), productMetric)
    expect(result.rows.slice(0, 2).map((row) => row.label)).toEqual(['Product 0', 'Product 1'])
    expect(result.truncated).toBe(true)

    const upstream = await metricRows(context({ products: [productFacts(10, true)] }), productMetric)
    expect(upstream.truncated).toBe(true)
    expect(upstream.rows).toHaveLength(10)
  })
})

describe('money and inventory drill-down integrity', () => {
  const product = (id: string, kind: 'product' | 'variant' | 'service', archived = false) => ({
    id, kind, name: id, archived, article: null, code: null, folder: null, salePrice: null,
  })
  const inventoryMetric = (measure: string): CatalogMetric => ({
    ...metric('source', 'records.payment', { connectionId: 'source_a' }),
    id: 'p.source_a.' + measure, family: 'products',
    measure: 'products.' + measure,
    unit: measure === 'returns_amount' ? 'money' : 'count',
  })

  it('uses real return amounts, never placeholder ones, in rows and total', async () => {
    const facts = {
      connectionId: 'source_a',
      cards: [product('first', 'product'), product('second', 'variant'), product('third', 'service')],
      lines: [
        { productId: 'first', at: '2026-11-14T10:00:00.000Z', kind: 'return', units: 2, revenue: 755 },
        { productId: 'second', at: '2026-11-15T10:00:00.000Z', kind: 'return', units: 1, revenue: 245 },
        { productId: 'third', at: '2026-11-16T10:00:00.000Z', kind: 'sale', units: 1, revenue: 900 },
      ],
      stock: [], cardsTruncated: false, documentsWithoutLines: 0, documentsTruncated: false,
      missing: [],
    } as unknown as ValueContext['products'][number]
    const ctx = context({ products: [facts] })
    const selected = inventoryMetric('returns_amount')
    const [total] = await metricValues(ctx, [selected], { series: false })
    const detail = await metricRows(ctx, selected)
    expect(total?.value).toBe(1_000)
    expect(detail.rows.map((row) => [row.label, row.value])).toEqual([
      ['first', 755], ['second', 245],
    ])
    expect(detail.rows.reduce((sum, row) => sum + (row.value ?? 0), 0)).toBe(total?.value)
  })

  it('keeps historical return amounts from archived product cards', async () => {
    const facts = {
      connectionId: 'source_a', cardsTruncated: false,
      cards: [product('archived-sale', 'product', true), product('active-sale', 'variant')],
      lines: [
        { productId: 'archived-sale', at: '2026-11-14T10:00:00.000Z', kind: 'return', units: 2, revenue: 900 },
        { productId: 'active-sale', at: '2026-11-14T10:00:00.000Z', kind: 'return', units: 1, revenue: 100 },
      ],
      stock: [], documentsWithoutLines: 0, documentsTruncated: false, missing: [],
    } as unknown as ValueContext['products'][number]
    const ctx = context({ products: [facts] })
    const selected = inventoryMetric('returns_amount')
    const [total] = await metricValues(ctx, [selected], { series: false })
    const detail = await metricRows(ctx, selected)
    expect(total?.value).toBe(1_000)
    expect(detail.rows.map((row) => [row.label, row.value])).toEqual([
      ['archived-sale', 900], ['active-sale', 100],
    ])
  })

  it('reconciles inventory totals and details for archived or missing cards, without invented costs', async () => {
    const facts = {
      connectionId: 'source_a', cardsTruncated: true,
      cards: [product('archived-stock', 'product', true), product('zero-stock', 'product')],
      stock: [
        { id: 'archived-stock', stock: 4, reserve: 1, cost: 100 },
        { id: 'uncataloged-stock', stock: 2, reserve: 3, cost: 200 },
        { id: 'zero-stock', stock: 0, reserve: 0, cost: 90 },
        { id: 'unknown-cost', stock: 2, reserve: 0, cost: null },
      ],
      lines: [], documentsWithoutLines: 0, documentsTruncated: false, missing: [],
    } as unknown as ValueContext['products'][number]
    const ctx = context({ products: [facts] })
    for (const [measure, expected] of [
      ['stock_units', 8], ['reserved_units', 4], ['stock_value', 800],
    ] as const) {
      const selected = inventoryMetric(measure)
      const [aggregate] = await metricValues(ctx, [selected], { series: false })
      const detail = await metricRows(ctx, selected)
      expect(aggregate?.value).toBe(expected)
      expect(detail.truncated).toBe(false)
      expect(detail.rows.reduce((sum, row) => sum + (row.value ?? 0), 0)).toBe(expected)
      expect(detail.rows.some((row) => row.label === 'uncataloged-stock')).toBe(true)
      expect(detail.rows.some((row) => row.label === 'archived-stock')).toBe(true)
      if (measure === 'stock_value') {
        expect(detail.rows).toHaveLength(2)
        expect(aggregate?.availability).toBe('partial')
      }
    }
  })

  it('keeps provider sales/return coverage separate and unknown documents never turn into zero', async () => {
    const make = (lines: Array<{ productId: string; at: string; kind: 'sale' | 'return'; units: number; revenue: number }>,
      missing: string[], documentsWithoutLines = 0, documentsTruncated = false) => ({
      connectionId: 'source_a', cards: [], stock: [], cardsTruncated: false,
      stockTruncated: false, lines, missing, documentsWithoutLines, documentsTruncated,
    }) as unknown as ValueContext['products'][number]
    const line = (kind: 'sale' | 'return', revenue: number) => ({
      productId: 'p', at: '2026-11-14T08:00:00.000Z', kind, units: 1, revenue,
    })
    const money = (measure: string): CatalogMetric => ({
      ...metric('source', 'records.payment', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
      id: 'p.source_a.' + measure, family: 'products', measure: 'products.' + measure,
    })
    const onlySales = make([line('sale', 1250)], ['retailsalesreturn'])
    const [sales, returns] = await metricValues(context({ products: [onlySales] }),
      [money('sales_revenue'), money('returns_amount')], { series: true })
    expect(sales).toMatchObject({ value: 1250, basis: 1, availability: 'ready' })
    expect(returns).toMatchObject({ value: null, basis: 0, availability: 'partial', reason: 'PARTIAL_SOURCE' })
    expect(returns?.series).toEqual([])
    const partialSales = make([line('sale', 250)], ['demand'])
    const [observed] = await metricValues(context({ products: [partialSales] }),
      [money('sales_revenue')], { series: false })
    expect(observed).toMatchObject({ value: 250, basis: 1, availability: 'partial' })
    for (const scope of [make([], [], 1), make([], [], 0, true)]) {
      const [unknown] = await metricValues(context({ products: [scope] }),
        [money('returns_amount')], { series: false })
      expect(unknown).toMatchObject({ value: null, basis: 0, availability: 'partial' })
    }
    const [zero] = await metricValues(context({ products: [make([], [])] }),
      [money('returns_amount')], { series: false })
    expect(zero).toMatchObject({ value: 0, basis: 0, availability: 'ready' })
  })

  it('reconciles real historical sale/return lines without catalog cards', async () => {
    const facts = {
      connectionId: 'source_a', cardsTruncated: true,
      cards: [product('archived-card', 'product', true)],
      stock: [], documentsTruncated: false, documentsWithoutLines: 0, missing: [],
      lines: [
        { productId: 'archived-card', at: '2026-11-11T01:00:00.000Z', kind: 'return', units: 1, revenue: 200 },
        { productId: 'not-in-catalog', at: '2026-11-12T01:00:00.000Z', kind: 'return', units: 2, revenue: 700 },
        { productId: 'not-in-catalog', at: '2026-11-13T01:00:00.000Z', kind: 'sale', units: 3, revenue: 990 },
      ],
    } as unknown as ValueContext['products'][number]
    const ctx = context({ products: [facts] })
    for (const [measure, expected] of [
      ['returns_amount', 900], ['returned_units', 3], ['sales_revenue', 990], ['sold_units', 3],
    ] as const) {
      const selected = inventoryMetric(measure)
      const [aggregate] = await metricValues(ctx, [selected], { series: false })
      const detail = await metricRows(ctx, selected)
      expect(aggregate?.value).toBe(expected)
      expect(detail.rows.reduce((sum, row) => sum + (row.value ?? 0), 0)).toBe(expected)
      expect(detail.rows.some((row) => row.label === 'not-in-catalog')).toBe(true)
      expect(detail.truncated).toBe(false)
    }
  })

  it('propagates unread inventory and bounded provider stock pages without inventing zero', async () => {
    const choose = (measure: string): CatalogMetric => ({
      ...metric('source', 'records.payment', { connectionId: 'source_a' }),
      id: 'p.source_a.' + measure, family: 'products', measure: 'products.' + measure,
      unit: measure === 'stock_value' ? 'money' : 'units',
    })
    const card = (id: string) => ({
      id, name: id, kind: 'product', archived: false,
      article: null, code: null, folder: null, salePrice: null, buyPrice: null,
    })
    const facts = (stock: Array<{ id: string; stock: number | null; reserve: number | null; cost: number | null }>,
      extra: Record<string, unknown> = {}) => ({
      connectionId: 'source_a', cards: [card('a')], stock, cardsTruncated: false,
      stockTruncated: false, lines: [], missing: [], documentsWithoutLines: 0,
      documentsTruncated: false, ...extra,
    }) as unknown as ValueContext['products'][number]

    const unknownCost = facts([{ id: 'a', stock: 3, reserve: 0, cost: null }])
    const [valuation] = await metricValues(context({ products: [unknownCost] }),
      [choose('stock_value')], { series: false })
    expect(valuation).toMatchObject({ value: null, basis: 0, availability: 'partial', reason: 'PARTIAL_SOURCE' })
    expect((await metricRows(context({ products: [unknownCost] }), choose('stock_value'))).rows).toEqual([])

    const freeItems = facts([{ id: 'a', stock: 3, reserve: 0, cost: 0 }])
    const [freeValue] = await metricValues(context({ products: [freeItems] }),
      [choose('stock_value')], { series: false })
    expect(freeValue).toMatchObject({ value: 0, basis: 1, availability: 'ready' })

    const noQuantities = facts([{ id: 'a', stock: null, reserve: null, cost: null }])
    for (const measure of ['stock_units', 'reserved_units']) {
      const [row] = await metricValues(context({ products: [noQuantities] }),
        [choose(measure)], { series: false })
      expect(row).toMatchObject({ value: null, basis: 0, availability: 'partial' })
    }

    const limited = facts([{ id: 'a', stock: 7, reserve: 2, cost: 100 }], { stockTruncated: true })
    const [partial] = await metricValues(context({ products: [limited] }),
      [choose('stock_units')], { series: false })
    expect(partial).toMatchObject({ value: 7, basis: 1, availability: 'partial' })
    const detail = await metricRows(context({ products: [limited] }), choose('stock_units'))
    expect(detail.truncated).toBe(true)
    expect(detail.rows).toHaveLength(1)
    const missing = facts([], { cards: [], missing: ['product'] })
    const [unknownDepletion] = await metricValues(context({ products: [missing] }),
      [choose('out_of_stock')], { series: false })
    expect(unknownDepletion).toMatchObject({ value: null, availability: 'partial' })
  })

  it('counts verified empty products/variants as one, not their stock, and never labels unknown stock empty', async () => {
    const facts = {
      connectionId: 'source_a', cardsTruncated: false,
      cards: [
        product('empty', 'product'), product('negative', 'variant'), product('positive', 'product'),
        product('unknown', 'product'), product('no_row', 'variant'),
        product('service', 'service'), product('archived', 'product', true),
      ],
      stock: [
        { id: 'empty', stock: 0 }, { id: 'negative', stock: -2 }, { id: 'positive', stock: 5 },
        { id: 'unknown', stock: null }, { id: 'service', stock: 0 }, { id: 'archived', stock: 0 },
      ],
      lines: [], documentsWithoutLines: 0, documentsTruncated: false, missing: [],
    } as unknown as ValueContext['products'][number]
    const ctx = context({ products: [facts] })
    const selected = inventoryMetric('out_of_stock')
    const [total] = await metricValues(ctx, [selected], { series: false })
    const detail = await metricRows(ctx, selected)
    expect(total).toMatchObject({ value: 2, basis: 3, availability: 'partial', reason: 'PARTIAL_SOURCE' })
    expect(detail.rows.map((row) => [row.label, row.value])).toEqual([['empty', 1], ['negative', 1]])
    expect(detail.rows.reduce((sum, row) => sum + (row.value ?? 0), 0)).toBe(total?.value)

    const noKnown = { ...facts, stock: [] } as unknown as ValueContext['products'][number]
    const [unknown] = await metricValues(context({ products: [noKnown] }), [selected], { series: false })
    expect(unknown).toMatchObject({ value: null, basis: 0, availability: 'partial' })
    expect((await metricRows(context({ products: [noKnown] }), selected)).rows).toEqual([])
  })
})

describe('bounded source row selection', () => {
  it('keeps latest matching rows with stable equal-time order and ignores other currencies for the limit', async () => {
    const at = '2026-11-16T12:00:00.000Z'
    const records = Array.from({ length: MAX_METRIC_ROWS + 505 }, (_, i) =>
      payment('record_' + i, 'source_a', i < 4 ? at :
        new Date(Date.parse('2026-11-11T00:00:00.000Z') + i * 1_000).toISOString(),
        'incoming', i + 1, 'RUB'))
    records.push(payment('usd', 'source_a', '2026-11-19T12:00:00.000Z', 'incoming', 99, 'USD'))
    records.push(payment('deleted', 'source_a', '2026-11-19T12:00:00.000Z', 'incoming', 99, 'RUB', true))
    const selected = metric('source', 'payment.amount.incoming', {
      connectionId: 'source_a', unit: 'money', currency: 'RUB',
    })
    const eligible = records.filter((row) => !row.deleted && row.attributes.amount.currency === 'RUB')
    const expected = eligible.sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))
      .slice(0, MAX_METRIC_ROWS).map((row) => row.attributes.amount.amountMinor)
    const actual = await metricRows(context({ records: records as ValueContext['records'] }), selected)
    expect(actual.truncated).toBe(true)
    expect(actual.rows.map((row) => row.value)).toEqual(expected)
    expect(actual.rows.slice(0, 4).map((row) => row.value)).toEqual([1, 2, 3, 4])

    // One non-matching currency after 2000 valid rows is not proof of truncation.
    const exactly = [...sourceRecords(MAX_METRIC_ROWS), payment('other', 'source_a', at, 'incoming', 5, 'USD')]
    const noFalseTruncation = await metricRows(context({ records: exactly as ValueContext['records'] }), selected)
    expect(noFalseTruncation.rows).toHaveLength(MAX_METRIC_ROWS)
    expect(noFalseTruncation.truncated).toBe(false)
  })
})

describe('consolidated Core PR #579 edge-case parity', () => {
  it('keeps an evidenced empty product catalog at zero, but an unread catalog at null', async () => {
    const selected: CatalogMetric = {
      ...metric('source', 'records.payment', { connectionId: 'source_a' }),
      id: 'p.source_a.out_of_stock', family: 'products',
      measure: 'products.out_of_stock', unit: 'count',
    }
    const base = {
      connectionId: 'source_a', cards: [], stock: [], stockTruncated: false,
      cardsTruncated: false, lines: [], documentsWithoutLines: 0,
      documentsTruncated: false, missing: [],
    } as unknown as ValueContext['products'][number]
    const [complete] = await metricValues(context({ products: [base] }), [selected], { series: false })
    expect(complete).toMatchObject({ value: 0, basis: 0, availability: 'ready' })
    const [unknown] = await metricValues(context({ products: [{ ...base, missing: ['product'] }] }), [selected], { series: false })
    expect(unknown).toMatchObject({ value: null, basis: 0, availability: 'partial' })
  })

  it('retains the latest matching 2000 of 12000 mixed source/currency records and stable ties', async () => {
    const selected = metric('source', 'payment.amount.incoming', {
      connectionId: 'source_a', unit: 'money', currency: 'RUB',
    })
    const origin = Date.parse('2026-11-12T00:00:00.000Z')
    const records = Array.from({ length: 12_000 }, (_, i) => ({
      ...payment('record_' + i, i % 2 ? 'source_b' : 'source_a',
        new Date(origin + (i % 3000) * 1000).toISOString(),
        'incoming', i, i % 3 ? 'RUB' : 'USD'),
      attributes: {
        direction: 'incoming', amount: { amountMinor: i, currency: i % 3 ? 'RUB' : 'USD' },
        displayLabel: 'record_' + i,
      },
    }))
    const expected = records.filter((r) =>
      !r.deleted && r.connectionId === 'source_a' && r.attributes.amount.currency === 'RUB'
    ).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, MAX_METRIC_ROWS)
    const actual = await metricRows(context({ records: records as ValueContext['records'] }), selected)
    expect(actual.rows.map((r) => r.label)).toEqual(expected.map((r) => r.attributes.displayLabel))
    expect(actual.truncated).toBe(true)
  })
})
