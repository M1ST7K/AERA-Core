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

  it('does not infer zero RUB income from old USD or refund observations in the same source', async () => {
    const records = [
      payment('old_usd', 'source_a', '2026-10-20T12:00:00.000Z', 'incoming', 9_000, 'USD'),
      payment('old_refund', 'source_a', '2026-11-04T12:00:00.000Z', 'refund', 300, 'RUB'),
      payment('new_rub', 'source_a', '2026-11-13T12:00:00.000Z', 'incoming', 1_200, 'RUB'),
      payment('unrelated_workspace_source', 'source_b', '2026-11-02T12:00:00.000Z', 'incoming', 500, 'RUB'),
    ] as ValueContext['records']
    const items = [
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
      metric('source', 'payment.amount.incoming', { connectionId: 'source_a', unit: 'money', currency: 'USD' }),
      metric('source', 'payment.amount.refund', { connectionId: 'source_a', unit: 'money', currency: 'RUB' }),
    ]
    const result = await metricValues(context({ records }), items, { series: true })
    expect(result.map((item) => [item.value, item.comparison])).toEqual([
      [1_200, null], [0, 0], [0, 300],
    ])
    expect(result.map((item) => item.basis)).toEqual([1, 0, 0])
    expect(result[0]?.series?.reduce((sum, day) => sum + day.value, 0)).toBe(1_200)
    expect(result[1]?.series).toEqual([])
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


describe('stockout metrics must never invent zero inventory', () => {
  const stockout: CatalogMetric = {
    ...metric('source', 'records.payment', { connectionId: 'source_a' }),
    id: 'p.source_a.out_of_stock',
    family: 'products',
    measure: 'products.out_of_stock',
    unit: 'count',
    periodic: false,
  }
  const product = (id: string, kind = 'product', archived = false) => ({
    id, kind, name: id, archived, article: null, code: null, folder: null, salePrice: null, buyPrice: null,
  })
  const inventory = (
    cards: Array<ReturnType<typeof product>>,
    stock: Array<{ id: string; stock: number | null }> | null,
    missing: string[] = [],
    cardsTruncated = false,
  ) => ({
    connectionId: 'source_a', builtAt: '2026-11-20T12:00:00.000Z',
    cards, cardsTruncated,
    stock: stock?.map((row) => ({ ...row, reserve: null, inTransit: null, cost: null })) ?? null,
    lines: [], documentsWithoutLines: 0, documentsTruncated: false, missing,
  }) as unknown as ValueContext['products'][number]
  const read = async (facts: ValueContext['products'][number]) => {
    const ctx = context({ products: [facts] })
    const [value] = await metricValues(ctx, [stockout], { series: false })
    return { value, ...(await metricRows(ctx, stockout)) }
  }

  it('counts only verified nonpositive product/variant stock and gives each row value 1', async () => {
    const facts = inventory([
      product('out_zero'), product('out_negative', 'variant'),
      product('available'), product('unread'), product('missing'),
      product('archived', 'product', true), product('service', 'service'),
    ], [
      { id: 'out_zero', stock: 0 }, { id: 'out_negative', stock: -2 },
      { id: 'available', stock: 12 }, { id: 'unread', stock: null },
      { id: 'archived', stock: 0 }, { id: 'service', stock: 0 },
    ])
    const result = await read(facts)
    expect(result.value).toMatchObject({
      value: 2, basis: 3, availability: 'partial', reason: 'PARTIAL_SOURCE',
    })
    expect(result.rows.map((r) => [r.label, r.value])).toEqual([
      ['out_zero', 1], ['out_negative', 1],
    ])
    expect(result.truncated).toBe(false)
    expect(result.rows.reduce((n, r) => n + (r.value ?? 0), 0)).toBe(result.value?.value)
  })

  it('reports null rather than a made-up stockout when all quantities are absent', async () => {
    for (const stock of [[], [{ id: 'unread', stock: null }]]) {
      const result = await read(inventory([product('unread')], stock))
      expect(result.value).toMatchObject({
        value: null, basis: 0, availability: 'partial', reason: 'PARTIAL_SOURCE',
      })
      expect(result.rows).toEqual([])
    }
    const unavailable = await read(inventory([product('unread')], null, ['stock']))
    expect(unavailable.value?.value).toBeNull()
    const unreadCatalog = await read(inventory([], [], ['product']))
    expect(unreadCatalog.value?.value).toBeNull()
    expect(unreadCatalog.value?.availability).toBe('partial')
  })

  it('distinguishes unknown stock acquisition value from a confirmed zero cost', async () => {
    const valueMetric: CatalogMetric = {
      ...stockout, id: 'p.source_a.stock_value', measure: 'products.stock_value', unit: 'money',
    }
    const card = product('priced')
    const asStock = (cost: number | null) => ({
      ...inventory([card], [{ id: 'priced', stock: 5 }]),
      stock: [{ id: 'priced', stock: 5, reserve: 0, inTransit: 0, cost }],
    })
    const unknown = await metricValues(context({ products: [asStock(null)] }), [valueMetric], { series: false })
    expect(unknown[0]).toMatchObject({
      value: null, basis: 0, availability: 'partial', reason: 'PARTIAL_SOURCE',
    })
    const noCost = await metricValues(context({ products: [asStock(0)] }), [valueMetric], { series: false })
    expect(noCost[0]).toMatchObject({ value: 0, basis: 1, availability: 'ready' })
    const known = await metricValues(context({ products: [asStock(70)] }), [valueMetric], { series: false })
    expect(known[0]).toMatchObject({ value: 350, basis: 1, availability: 'ready' })
  })

  it('preserves true zero for a fully observed stocked catalog and respects upstream truncation', async () => {
    const ready = await read(inventory([product('available')], [{ id: 'available', stock: 10 }]))
    expect(ready.value).toMatchObject({ value: 0, basis: 1, availability: 'ready' })
    expect(ready.rows).toEqual([])
    const empty = await read(inventory([], []))
    expect(empty.value).toMatchObject({ value: 0, basis: 0, availability: 'ready' })
    const limited = await read(inventory([product('out')], [{ id: 'out', stock: 0 }], [], true))
    expect(limited.value).toMatchObject({ value: 1, availability: 'partial' })
    expect(limited.rows).toHaveLength(1)
    expect(limited.truncated).toBe(true)
  })
})

describe('bounded source detail ranking parity', () => {
  const sourceMetric = metric('source', 'payment.amount.incoming', {
    connectionId: 'source_a', unit: 'money', currency: 'RUB',
  })

  it('keeps the newest 2000 matching rows, never sorts irrelevant currency or source records', async () => {
    const origin = Date.parse('2026-11-12T00:00:00.000Z')
    const records = Array.from({ length: 12_000 }, (_, i) => {
      const at = new Date(origin + (i % 3000) * 1000).toISOString()
      const r = payment('record_' + i, i % 2 ? 'source_b' : 'source_a',
        at, 'incoming', i, i % 3 ? 'RUB' : 'USD')
      return { ...r, attributes: { ...r.attributes, displayLabel: 'record_' + i } }
    })
    const expected = records.filter((r) =>
      !r.deleted && r.connectionId === 'source_a' && r.attributes.amount.currency === 'RUB'
    ).sort((a, b) => b.occurredAt.localeCompare(a.occurredAt)).slice(0, MAX_METRIC_ROWS)
    const result = await metricRows(context({ records: records as ValueContext['records'] }), sourceMetric)
    expect(result.rows.map((r) => r.label)).toEqual(expected.map((r) => r.attributes.displayLabel))
    expect(result.truncated).toBe(
      records.filter((r) => r.connectionId === 'source_a' && r.attributes.amount.currency === 'RUB').length > MAX_METRIC_ROWS
    )
  })

  it('keeps input order for equal time and respects exactly-2000 cap', async () => {
    const records = Array.from({ length: MAX_METRIC_ROWS + 1 }, (_, i) =>
      ({ ...payment('same_' + i, 'source_a', '2026-11-13T00:00:00.000Z', 'incoming', i, 'RUB'),
        attributes: { direction: 'incoming', amount: { amountMinor: i, currency: 'RUB' }, displayLabel: 'same_' + i } }))
    const ctx = context({ records: records as ValueContext['records'] })
    const many = await metricRows(ctx, sourceMetric)
    expect(many.truncated).toBe(true)
    expect(many.rows.map((r) => r.label)).toEqual(records.slice(0, MAX_METRIC_ROWS).map((r) => r.attributes.displayLabel))
    const exact = await metricRows(context({ records: records.slice(0, MAX_METRIC_ROWS) as ValueContext['records'] }), sourceMetric)
    expect(exact.truncated).toBe(false)
  })
})

describe('product monetary return detail parity', () => {
  it('shows actual returned minor currency amounts rather than counting every catalog card', async () => {
    const facts = {
      connectionId: 'source_a', builtAt: '2026-11-20T12:00:00.000Z',
      cards: [
        { id: 'item_a', name: 'A', kind: 'product', archived: false, article: null, code: null, folder: null, salePrice: null, buyPrice: null },
        { id: 'item_b', name: 'B', kind: 'variant', archived: false, article: null, code: null, folder: null, salePrice: null, buyPrice: null },
        { id: 'item_no_returns', name: 'No returns', kind: 'product', archived: false, article: null, code: null, folder: null, salePrice: null, buyPrice: null },
      ],
      cardsTruncated: false, stock: null, documentsWithoutLines: 0, documentsTruncated: false, missing: [],
      lines: [
        { productId: 'item_a', at: '2026-11-12T12:00:00.000Z', kind: 'sale', revenue: 9_000, units: 3 },
        { productId: 'item_a', at: '2026-11-13T12:00:00.000Z', kind: 'return', revenue: 450, units: 1 },
        { productId: 'item_b', at: '2026-11-14T12:00:00.000Z', kind: 'return', revenue: 1_200, units: 2 },
        { productId: 'item_b', at: '2026-11-01T12:00:00.000Z', kind: 'return', revenue: 10_000, units: 4 },
      ],
    } as ValueContext['products'][number]
    const returnsMetric: CatalogMetric = {
      ...metric('source', 'records.payment', { connectionId: 'source_a' }),
      id: 'p.source_a.returns_amount', family: 'products', measure: 'products.returns_amount',
      unit: 'money', currency: 'RUB', periodic: true,
    }
    const ctx = context({ products: [facts] })
    const [aggregate] = await metricValues(ctx, [returnsMetric], { series: false })
    const details = await metricRows(ctx, returnsMetric)
    expect(aggregate?.value).toBe(1650)
    expect(details.rows.map((row) => [row.label, row.value])).toEqual([
      ['B', 1200], ['A', 450],
    ])
    expect(details.rows.reduce((total, row) => total + (row.value ?? 0), 0)).toBe(aggregate?.value)
    expect(details.truncated).toBe(false)
  })
})

describe('product KPI source-grain parity', () => {
  const productMetric = (measure: string, unit: CatalogMetric['unit'] = 'units'): CatalogMetric => ({
    ...metric('source', 'records.payment', { connectionId: 'source_a' }),
    id: 'p.source_a.' + measure, family: 'products',
    measure: 'products.' + measure, unit, periodic: !['stock_units', 'stock_value', 'reserved_units'].includes(measure),
  })
  const product = (id: string, archived = false) => ({
    id, name: id.toUpperCase(), kind: 'product', archived, article: null,
    code: null, folder: null, salePrice: null, buyPrice: null,
  })
  const facts = (extra: Record<string, unknown>): ValueContext['products'][number] => ({
    connectionId: 'source_a', builtAt: '2026-11-20T12:00:00.000Z',
    cards: [], cardsTruncated: false, stock: null, lines: [],
    documentsWithoutLines: 0, documentsTruncated: false, missing: [], ...extra,
  } as ValueContext['products'][number])
  const verify = async (data: ValueContext['products'][number], measure: string, expected: number, unit: CatalogMetric['unit'] = 'units') => {
    const ctx = context({ products: [data] })
    const selection = productMetric(measure, unit)
    const [metricValue] = await metricValues(ctx, [selection], { series: false })
    const detail = await metricRows(ctx, selection)
    expect(metricValue?.value).toBe(expected)
    expect(detail.truncated).toBe(false)
    expect(detail.rows.reduce((sum, row) => sum + (row.value ?? 0), 0)).toBe(expected)
    return { metricValue, detail }
  }

  it('stock units, reserves and money use the exact stock rows including archive and missing cards', async () => {
    const store = facts({
      cards: [product('active'), product('archived', true)],
      stock: [
        { id: 'active', stock: 4, reserve: 2, inTransit: 0, cost: 100 },
        { id: 'archived', stock: 2, reserve: 3, inTransit: 0, cost: 50 },
        { id: 'orphan', stock: 1, reserve: 7, inTransit: 0, cost: 60 },
        { id: 'negative', stock: -3, reserve: 0, inTransit: 0, cost: 500 },
        { id: 'unpriced', stock: 5, reserve: 1, inTransit: 0, cost: null },
      ],
    })
    const units = await verify(store, 'stock_units', 9)
    expect(units.detail.rows.some((row) => row.label === 'ORPHAN')).toBe(false)
    expect(units.detail.rows.some((row) => row.label === 'orphan' && row.value === 1)).toBe(true)
    expect(units.detail.rows.some((row) => row.label === 'ARCHIVED' && row.value === 2)).toBe(true)
    await verify(store, 'reserved_units', 13)
    const value = await verify(store, 'stock_value', 560, 'money')
    expect(value.metricValue?.availability).toBe('partial')
    expect(value.detail.rows.map((row) => [row.label, row.value])).toEqual([
      ['ACTIVE', 400], ['ARCHIVED', 100], ['orphan', 60],
    ])
  })

  it('sale and return row sums use all period line items, even without a catalog card', async () => {
    const store = facts({
      cards: [product('active'), product('archived', true)],
      lines: [
        { productId: 'active', kind: 'sale', at: '2026-11-12T12:00:00.000Z', units: 2, revenue: 1000 },
        { productId: 'archived', kind: 'sale', at: '2026-11-13T12:00:00.000Z', units: 1, revenue: 400 },
        { productId: 'orphan', kind: 'sale', at: '2026-11-14T12:00:00.000Z', units: 1, revenue: 200 },
        { productId: 'archived', kind: 'return', at: '2026-11-16T12:00:00.000Z', units: 1, revenue: 100 },
        { productId: 'orphan', kind: 'return', at: '2026-11-17T12:00:00.000Z', units: 2, revenue: 300 },
        { productId: 'orphan', kind: 'return', at: '2026-11-01T12:00:00.000Z', units: 20, revenue: 9999 },
      ],
    })
    const sold = await verify(store, 'sold_units', 4)
    expect(sold.detail.rows.some((row) => row.label === 'ARCHIVED')).toBe(true)
    expect(sold.detail.rows.some((row) => row.label === 'orphan')).toBe(true)
    await verify(store, 'sales_revenue', 1600, 'money')
    await verify(store, 'returned_units', 3)
    const returned = await verify(store, 'returns_amount', 400, 'money')
    expect(returned.detail.rows.map((row) => row.label)).toEqual(['orphan', 'ARCHIVED'])
  })
})
