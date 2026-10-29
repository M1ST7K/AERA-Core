import type { CanonicalRecord, CrossConnectionLinkRule, PaymentDecision } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { buildIdentityGraph } from './index'

const AT = '2026-09-20T10:00:00.000Z'

const record = (
  id: string,
  connectionId: string,
  canonicalType: CanonicalRecord['canonicalType'],
  providerEntityType: string,
  providerEntityId: string,
  extra: Partial<CanonicalRecord> = {},
): CanonicalRecord => ({
  id,
  workspaceId: 'ws',
  connectionId,
  canonicalType,
  source: { providerEntityType, providerEntityId },
  mappingVersion: 1,
  attributes: {},
  relations: {},
  identifiers: [],
  crossReferences: [],
  presentFields: [],
  occurredAt: AT,
  updatedAt: AT,
  deleted: false,
  provenance: { provider: 'rest-api', connectorVersion: '1.0.0' },
  ...extra,
})

const rule: CrossConnectionLinkRule = {
  id: 'link',
  workspaceId: 'ws',
  fromConnectionId: 'conn_b',
  field: 'order_ref',
  toConnectionId: 'conn_a',
  toProviderEntityType: 'orders',
  method: 'exact_external_id',
}

describe('cross-connection payment linking', () => {
  const order = record('o1', 'conn_a', 'order', 'orders', 'ORD-1')
  const other = record('o2', 'conn_a', 'order', 'orders', 'ORD-2')

  it('attaches a payment to an outcome in another connection through a link rule', () => {
    const payment = record('p1', 'conn_b', 'payment', 'payments', 'PAY-1', {
      crossReferences: [{ field: 'order_ref', value: 'ORD-1' }],
    })
    const graph = buildIdentityGraph([order, other, payment], [rule], AT)
    const cluster = graph.clusters.find((c) => c.members.some((m) => m.id === 'o1'))
    expect(cluster?.paymentIds).toEqual(['p1'])
    expect(graph.unmatchedPaymentIds).toEqual([])
    expect(graph.links).toContainEqual(
      expect.objectContaining({ leftId: 'p1', rightId: 'o1', method: 'exact_external_id' }),
    )
  })

  it('never invents a link: no rule, unknown target or ambiguous references stay unmatched', () => {
    const noRule = record('p2', 'conn_b', 'payment', 'payments', 'PAY-2', {
      crossReferences: [{ field: 'order_ref', value: 'ORD-1' }],
    })
    expect(buildIdentityGraph([order, noRule], [], AT).unmatchedPaymentIds).toEqual(['p2'])
    const unknown = record('p3', 'conn_b', 'payment', 'payments', 'PAY-3', {
      crossReferences: [{ field: 'order_ref', value: 'ORD-404' }],
    })
    expect(buildIdentityGraph([order, unknown], [rule], AT).unmatchedPaymentIds).toEqual(['p3'])
    const ambiguous = record('p4', 'conn_b', 'payment', 'payments', 'PAY-4', {
      crossReferences: [
        { field: 'order_ref', value: 'ORD-1' },
        { field: 'invoice_ref', value: 'ORD-2' },
      ],
    })
    const graph = buildIdentityGraph(
      [order, other, ambiguous],
      [rule, { ...rule, id: 'link2', field: 'invoice_ref' }],
      AT,
    )
    expect(graph.unmatchedPaymentIds).toEqual(['p4'])
  })
})

describe('payment check decisions', () => {
  const order = record('o1', 'conn_a', 'order', 'orders', 'ORD-1')
  const other = record('o2', 'conn_a', 'order', 'orders', 'ORD-2')
  const linkedPayment = record('p1', 'conn_a', 'payment', 'payments', 'PAY-1', {
    relations: { outcome: { providerEntityType: 'orders', providerEntityId: 'ORD-1' } },
  })
  const loosePayment = record('p2', 'conn_b', 'payment', 'payments', 'PAY-2')
  const decision = (
    paymentId: string,
    kind: PaymentDecision['kind'],
    outcomeRecordId: string | null = null,
  ): PaymentDecision => ({
    workspaceId: 'ws',
    paymentId,
    kind,
    outcomeRecordId,
    decidedBy: 'user_1',
    decidedAt: AT,
  })
  const clusterOf = (graph: ReturnType<typeof buildIdentityGraph>, recordId: string) =>
    graph.clusters.find((c) => c.members.some((m) => m.id === recordId))

  it('a person can link an unmatched payment, and the link is marked as manual', () => {
    const graph = buildIdentityGraph([order, other, loosePayment], [], AT, [
      decision('p2', 'linked', 'o2'),
    ])
    expect(clusterOf(graph, 'o2')?.paymentIds).toEqual(['p2'])
    expect(graph.unmatchedPaymentIds).toEqual([])
    expect(graph.paymentDecisions.get('p2')?.kind).toBe('linked')
    expect(graph.links).toContainEqual(
      expect.objectContaining({ leftId: 'p2', rightId: 'o2', method: 'manual_resolution' }),
    )
  })

  it("a person's link overrides the automatic one", () => {
    const graph = buildIdentityGraph([order, other, linkedPayment], [], AT, [
      decision('p1', 'linked', 'o2'),
    ])
    expect(clusterOf(graph, 'o1')?.paymentIds).toEqual([])
    expect(clusterOf(graph, 'o2')?.paymentIds).toEqual(['p1'])
  })

  it('a link to an outcome that no longer exists falls back to automatic matching', () => {
    const graph = buildIdentityGraph([order, linkedPayment], [], AT, [
      decision('p1', 'linked', 'gone'),
    ])
    expect(clusterOf(graph, 'o1')?.paymentIds).toEqual(['p1'])
    expect(graph.paymentDecisions.has('p1')).toBe(false)
  })

  it('"not from a customer" takes the payment out of every outcome and out of unmatched', () => {
    const graph = buildIdentityGraph([order, linkedPayment, loosePayment], [], AT, [
      decision('p1', 'not_customer'),
      decision('p2', 'not_customer'),
    ])
    expect(clusterOf(graph, 'o1')?.paymentIds).toEqual([])
    expect(graph.unmatchedPaymentIds).toEqual([])
    expect(graph.excludedPaymentIds.sort()).toEqual(['p1', 'p2'])
  })

  it('confirming keeps the automatic match and only applies while there is one', () => {
    const graph = buildIdentityGraph([order, linkedPayment, loosePayment], [], AT, [
      decision('p1', 'confirmed'),
      decision('p2', 'confirmed'),
    ])
    expect(clusterOf(graph, 'o1')?.paymentIds).toEqual(['p1'])
    expect(graph.paymentDecisions.has('p1')).toBe(true)
    expect(graph.paymentDecisions.has('p2')).toBe(false)
    expect(graph.unmatchedPaymentIds).toEqual(['p2'])
  })
})
