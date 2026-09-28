import type { CanonicalRecord, CrossConnectionLinkRule } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { buildIdentityGraph, businessGraphEdges } from './index'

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

describe('materialized business graph edges', () => {
  it('turns deterministic identity links into directional, inspectable business relations', () => {
    const customer = record('c1', 'conn_a', 'customer', 'contacts', 'C-1')
    const session = record('s1', 'conn_a', 'web_session', 'sessions', 'S-1', {
      identifiers: [{ method: 'aera_lead_id', value: 'lead-1' }],
    })
    const lead = record('l1', 'conn_a', 'lead', 'leads', 'L-1', {
      identifiers: [{ method: 'aera_lead_id', value: 'lead-1' }],
    })
    const order = record('o3', 'conn_a', 'order', 'orders', 'ORD-3', {
      relations: {
        lead: { providerEntityType: 'leads', providerEntityId: 'L-1' },
        customer: { providerEntityType: 'contacts', providerEntityId: 'C-1' },
      },
    })
    const payment = record('p5', 'conn_a', 'payment', 'payments', 'PAY-5', {
      relations: { outcome: { providerEntityType: 'orders', providerEntityId: 'ORD-3' } },
    })

    const graph = buildIdentityGraph([customer, session, lead, order, payment], [], AT)
    const edges = businessGraphEdges(graph, AT)

    expect(edges.map((edge) => edge.relationType)).toEqual(
      expect.arrayContaining([
        'customer_owns_outcome',
        'lead_progressed_to_outcome',
        'session_generated_lead',
        'outcome_settled_by_payment',
      ]),
    )
    expect(edges).toContainEqual(
      expect.objectContaining({
        fromRecordId: 's1',
        toRecordId: 'l1',
        relationType: 'session_generated_lead',
        attributionMethod: 'aera_lead_id',
        confidence: 1,
      }),
    )
    expect(edges).toContainEqual(
      expect.objectContaining({
        fromRecordId: 'o3',
        toRecordId: 'p5',
        relationType: 'outcome_settled_by_payment',
      }),
    )
  })
})
