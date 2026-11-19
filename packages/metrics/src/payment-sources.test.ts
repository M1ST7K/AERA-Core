import { describe, expect, it } from 'vitest'
import { defineCapabilities, type CanonicalRecord, type Connection } from '@aera/domain'
import {
  computePaymentSources,
  defaultMainSource,
  dedupePayments,
  resolveMainSource,
} from './payment-sources'

const connection = (
  id: string,
  patch: Partial<Connection> & { payments?: boolean } = {},
): Connection => ({
  id,
  workspaceId: 'ws',
  kind: 'business',
  position: 1,
  providerKey: 'x',
  providerVersion: '1',
  displayName: id,
  accountDescriptor: '',
  category: 'erp',
  capabilities: defineCapabilities({ payments: patch.payments ?? true }),
  health: { status: 'healthy', errorCount: 0 },
  createdAt: '2026-01-01T00:00:00.000Z',
  ...patch,
})

let seq = 0
const payment = (
  connectionId: string,
  amountMinor: number | null,
  occurredAt: string,
  patch: Partial<CanonicalRecord['attributes']> & {
    canonicalType?: CanonicalRecord['canonicalType']
    deleted?: boolean
  } = {},
): CanonicalRecord => {
  const { canonicalType, deleted, ...attributes } = patch
  seq += 1
  return {
    id: `p${seq}`,
    workspaceId: 'ws',
    connectionId,
    canonicalType: canonicalType ?? 'payment',
    source: { providerEntityType: 'payment', providerEntityId: `p${seq}` },
    mappingVersion: 1,
    attributes: {
      confirmed: true,
      direction: 'incoming',
      ...(amountMinor === null ? {} : { amount: { amountMinor, currency: 'RUB' } }),
      ...attributes,
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt,
    updatedAt: occurredAt,
    deleted: deleted ?? false,
    provenance: { provider: 'x', connectorVersion: '1' },
  }
}

const period = { from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' }
const comparison = { from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z' }
const run = (
  connections: Connection[],
  records: CanonicalRecord[],
  mainSource = 'all',
  excluded?: Set<string>,
) =>
  computePaymentSources({
    baseCurrency: 'RUB',
    connections,
    records,
    period,
    comparison,
    mainSource,
    ...(excluded ? { excludedPaymentIds: excluded } : {}),
  })

describe('main source selection', () => {
  const bank = connection('bank', { category: 'payments', position: 3 })
  const erp = connection('erp', { position: 1 })
  const crm = connection('crm', { payments: false, category: 'crm', position: 2 })

  it('defaults to the first bank-category source, even behind an earlier ERP', () => {
    expect(defaultMainSource([erp, crm, bank])).toBe('bank')
  })
  it('falls back to the first payment-capable source, then to all', () => {
    expect(defaultMainSource([crm, erp])).toBe('erp')
    expect(defaultMainSource([crm])).toBe('all')
    expect(defaultMainSource([])).toBe('all')
  })
  it('ignores disconnected sources', () => {
    const gone = connection('gone', {
      category: 'payments',
      health: { status: 'disconnected', errorCount: 0 },
    })
    expect(defaultMainSource([gone, erp])).toBe('erp')
  })
  it('keeps a valid stored choice and reverts to the default when it is gone', () => {
    expect(resolveMainSource('all', [erp, bank])).toEqual({ mainSource: 'all', isDefault: false })
    expect(resolveMainSource('erp', [erp, bank])).toEqual({ mainSource: 'erp', isDefault: false })
    expect(resolveMainSource('crm', [erp, crm, bank])).toEqual({
      mainSource: 'bank',
      isDefault: true,
    })
    expect(resolveMainSource(undefined, [erp, bank])).toEqual({
      mainSource: 'bank',
      isDefault: true,
    })
  })
})

describe('payment sources', () => {
  const bank = connection('bank', { category: 'payments', position: 1 })
  const erp = connection('erp', { position: 2 })

  it('counts only confirmed incoming payments: no orders, refunds, unconfirmed or deleted', () => {
    const result = run(
      [bank],
      [
        payment('bank', 1000, '2026-11-05T10:00:00.000Z'),
        payment('bank', 999, '2026-11-05T10:00:00.000Z', { canonicalType: 'order' }),
        payment('bank', 500, '2026-11-06T10:00:00.000Z', { direction: 'refund' }),
        payment('bank', 700, '2026-11-06T10:00:00.000Z', { confirmed: false }),
        payment('bank', 800, '2026-11-06T10:00:00.000Z', { deleted: true }),
        payment('bank', 300, '2026-11-07T10:00:00.000Z'),
      ],
    )
    expect(result.sources[0]!.paidMinor).toBe(1300)
    expect(result.total.paidMinor).toBe(1300)
  })

  it('reports null, not 0, where a source has no data, and previous period separately', () => {
    const result = run(
      [bank, erp],
      [
        payment('bank', 400, '2026-10-10T00:00:00.000Z'),
        payment('erp', 100, '2026-11-02T00:00:00.000Z'),
      ],
    )
    const byId = Object.fromEntries(result.sources.map((s) => [s.connectionId, s]))
    expect(byId['bank']).toMatchObject({ paidMinor: null, previousPaidMinor: 400 })
    expect(byId['erp']).toMatchObject({ paidMinor: 100, previousPaidMinor: null })
    expect(run([bank], []).total).toEqual({
      paidMinor: null,
      previousPaidMinor: null,
      averagePaymentMinor: null,
      previousAveragePaymentMinor: null,
      duplicatesRemoved: 0,
    })
  })

  it('does not guess a partial sum when an amount is missing, and skips foreign currency', () => {
    const result = run(
      [bank],
      [
        payment('bank', 100, '2026-11-05T00:00:00.000Z'),
        payment('bank', null, '2026-11-06T00:00:00.000Z'),
        payment('bank', 900, '2026-11-07T00:00:00.000Z', {
          amount: { amountMinor: 900, currency: 'USD' },
        }),
      ],
    )
    expect(result.sources[0]!.paidMinor).toBeNull()
    expect(result.total.paidMinor).toBeNull()
  })

  it('averages verified incoming payments, not completed deals, in the same exact cohort as paidMinor', () => {
    const result = run([bank], [
      payment('bank', 100, '2026-11-02T00:00:00.000Z'),
      payment('bank', 201, '2026-11-03T00:00:00.000Z'),
      payment('bank', 200, '2026-10-03T00:00:00.000Z'),
      payment('bank', 600, '2026-10-04T00:00:00.000Z'),
      payment('bank', 10000, '2026-11-03T00:00:00.000Z', { confirmed: false }),
      payment('bank', 300, '2026-11-04T00:00:00.000Z', { direction: 'refund' }),
    ])
    expect(result.total).toMatchObject({
      paidMinor: 301, previousPaidMinor: 800,
      averagePaymentMinor: 151, previousAveragePaymentMinor: 400,
    })
    expect(result.sources[0]).toMatchObject({
      averagePaymentMinor: 151, previousAveragePaymentMinor: 400,
    })
  })

  it('does not claim a mean from missing money, another currency or negative incoming corrections', () => {
    const missing = run([bank], [payment('bank', 100, '2026-11-01T00:00:00.000Z'), payment('bank', null, '2026-11-02T00:00:00.000Z')])
    expect(missing.total.averagePaymentMinor).toBeNull()
    const foreign = run([bank], [
      payment('bank', 100, '2026-11-01T00:00:00.000Z'),
      payment('bank', 900, '2026-11-01T00:00:00.000Z', { amount: { amountMinor: 900, currency: 'USD' } }),
    ])
    expect(foreign.total.paidMinor).toBe(100)
    expect(foreign.total.averagePaymentMinor).toBeNull()
    expect(foreign.sources[0]!.averagePaymentMinor).toBeNull()
    const negative = run([bank], [payment('bank', 300, '2026-11-01T00:00:00.000Z'), payment('bank', -50, '2026-11-02T00:00:00.000Z')])
    expect(negative.total.averagePaymentMinor).toBeNull()
    const overflow = run([bank], [payment('bank', Number.MAX_SAFE_INTEGER, '2026-11-01T00:00:00.000Z'), payment('bank', 1, '2026-11-02T00:00:00.000Z')])
    expect(overflow.total.averagePaymentMinor).toBeNull()
  })

  it('has a verified zero average only when a confirmed zero-amount payment really exists', () => {
    expect(run([bank], []).total.averagePaymentMinor).toBeNull()
    expect(run([bank], [payment('bank', 0, '2026-11-01T00:00:00.000Z')]).total.averagePaymentMinor).toBe(0)
  })

  it('honours payments marked as not from a customer', () => {
    const keep = payment('bank', 100, '2026-11-05T00:00:00.000Z')
    const drop = payment('bank', 250, '2026-11-05T00:00:00.000Z')
    expect(run([bank], [keep, drop], 'all', new Set([drop.id])).total.paidMinor).toBe(100)
  })

  it('ignores records of sources that cannot report payments or are disconnected', () => {
    const crm = connection('crm', { payments: false, category: 'crm' })
    const result = run([bank, crm], [payment('crm', 5000, '2026-11-05T00:00:00.000Z')])
    expect(result.sources.map((s) => s.connectionId)).toEqual(['bank'])
    expect(result.total.paidMinor).toBeNull()
  })

  it('maps connection health and last sync', () => {
    const sick = connection('sick', {
      health: {
        status: 'action_required',
        errorCount: 1,
        lastIncrementalSyncAt: '2026-11-10T00:00:00.000Z',
        lastWebhookAt: '2026-11-12T00:00:00.000Z',
      },
    })
    const row = run([bank, sick], []).sources.find((s) => s.connectionId === 'sick')!
    expect(row.health).toBe('attention')
    expect(row.lastSyncAt).toBe('2026-11-12T00:00:00.000Z')
    expect(run([bank], []).sources[0]!.health).toBe('ok')
  })

  describe('deduplicated total', () => {
    it('does not invent a cross-source total from coincident amounts', () => {
      const result = run(
        [bank, erp],
        [
          payment('bank', 150000, '2026-11-05T09:00:00.000Z'),
          payment('erp', 150000, '2026-11-05T00:00:00.000Z'),
          payment('erp', 42000, '2026-11-06T00:00:00.000Z'),
        ],
      )
      expect(result.total).toEqual({
        paidMinor: null,
        previousPaidMinor: null,
        averagePaymentMinor: null,
        previousAveragePaymentMinor: null,
        duplicatesRemoved: 0,
      })
      // Per-source figures stay each source's own.
      expect(result.sources.map((s) => s.paidMinor)).toEqual([150000, 192000])
    })

    it('does not merge different amounts, long gaps, same-connection repeats or other currencies', () => {
      const result = run(
        [bank, erp],
        [
          payment('bank', 100, '2026-11-05T09:00:00.000Z'),
          payment('erp', 101, '2026-11-05T09:00:00.000Z'),
          payment('bank', 200, '2026-11-05T09:00:00.000Z'),
          payment('erp', 200, '2026-11-07T09:00:00.000Z'),
          payment('bank', 300, '2026-11-08T09:00:00.000Z'),
          payment('bank', 300, '2026-11-08T10:00:00.000Z'),
        ],
      )
      expect(result.total.duplicatesRemoved).toBe(0)
      expect(result.total.paidMinor).toBeNull()
      expect(result.sources.map((s) => s.paidMinor)).toEqual([900, 301])
    })

    it('keeps all three equal but independently observed payments until a verified link exists', () => {
      const { kept, removed } = dedupePayments([
        {
          record: payment('bank', 5, '2026-11-05T09:00:00.000Z'),
          at: Date.parse('2026-11-05T09:00:00.000Z'),
          amount: 5,
        },
        {
          record: payment('bank', 5, '2026-11-05T10:00:00.000Z'),
          at: Date.parse('2026-11-05T10:00:00.000Z'),
          amount: 5,
        },
        {
          record: payment('erp', 5, '2026-11-05T09:30:00.000Z'),
          at: Date.parse('2026-11-05T09:30:00.000Z'),
          amount: 5,
        },
      ])
      expect(kept).toHaveLength(3)
      expect(removed).toHaveLength(0)
    })

    it('never merges payments whose amount is unknown', () => {
      const result = run(
        [bank, erp],
        [
          payment('bank', null, '2026-11-05T09:00:00.000Z'),
          payment('erp', null, '2026-11-05T09:00:00.000Z'),
        ],
      )
      expect(result.total.duplicatesRemoved).toBe(0)
    })
  })


  it('never treats a batch acquiring settlement as one of its constituent purchases', () => {
    const card1 = payment('erp', 5000, '2026-11-05T11:00:00.000Z')
    const card2 = payment('erp', 15000, '2026-11-05T12:00:00.000Z')
    const settlement = payment('bank', 20000, '2026-11-06T08:00:00.000Z')
    const result = run([bank, erp], [card1, card2, settlement])
    expect(result.sources.map((source) => source.paidMinor)).toEqual([20000, 20000])
    expect(result.total.paidMinor).toBeNull()
    expect(result.total.averagePaymentMinor).toBeNull()
    expect(result.total.duplicatesRemoved).toBe(0)
  })

  it('never merges distinct sales from separate sources with identical amount and time', () => {
    const a = payment('bank', 6000, '2026-11-05T09:00:00.000Z')
    const b = payment('erp', 6000, '2026-11-05T09:00:00.000Z')
    const { kept, removed } = dedupePayments([
      { record: a, at: Date.parse(a.occurredAt), amount: 6000 },
      { record: b, at: Date.parse(b.occurredAt), amount: 6000 },
    ])
    expect(kept.map((candidate) => candidate.record.id)).toEqual([a.id, b.id])
    expect(removed).toEqual([])
    expect(run([bank, erp], [a, b]).total.paidMinor).toBeNull()
  })

  describe('daily line', () => {
    const records = [
      payment('bank', 100, '2026-11-05T09:00:00.000Z'),
      payment('erp', 100, '2026-11-05T10:00:00.000Z'),
      payment('erp', 50, '2026-11-06T10:00:00.000Z'),
    ]
    it('follows the main source', () => {
      expect(run([bank, erp], records, 'erp').daily).toEqual([
        { date: '2026-11-05', paidMinor: null },
        { date: '2026-11-06', paidMinor: null },
      ])
    })
    it('marks unverified combined daily totals unknown without dropping customer sales', () => {
      expect(run([bank, erp], records, 'all').daily).toEqual([
        { date: '2026-11-05', paidMinor: 100 },
        { date: '2026-11-06', paidMinor: 50 },
      ])
    })
  })
})
