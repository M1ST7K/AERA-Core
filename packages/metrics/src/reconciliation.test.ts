import { describe, expect, it } from 'vitest'
import type { CanonicalRecord } from '@aera/domain'
import type { IdentityGraph } from '@aera/identity'
import { projectReconciliation } from './reconciliation'
import type { Resolution } from './resolve'

const payment = (id: string, amountMinor: number): CanonicalRecord =>
  ({
    id,
    workspaceId: 'ws',
    connectionId: 'pay',
    canonicalType: 'payment',
    source: { providerEntityType: 'payment', providerEntityId: id },
    mappingVersion: 1,
    attributes: { amount: { amountMinor, currency: 'RUB' }, confirmed: true },
    identifiers: [],
    relations: {},
    crossReferences: [],
    occurredAt: '2026-10-19T00:00:00.000Z',
    ingestedAt: '2026-10-19T00:00:00.000Z',
    deleted: false,
  }) as unknown as CanonicalRecord

describe('payment reconciliation projection', () => {
  it('classifies matched, unmatched and amount-mismatch partials', () => {
    const matched = payment('pay_ok', 100)
    const unmatched = payment('pay_none', 50)
    const partial = payment('pay_partial', 80)
    const graph = {
      records: new Map([
        [matched.id, matched],
        [unmatched.id, unmatched],
        [partial.id, partial],
      ]),
      clusters: [
        {
          id: 'oc1',
          members: [],
          leadIds: [],
          customerIds: [],
          paymentIds: [matched.id, partial.id],
          sessionLinks: [],
          ambiguous: false,
          occurredAt: '2026-10-19T00:00:00.000Z',
        },
      ],
      clusterOfRecord: new Map(),
      leadSessionLinks: new Map(),
      unmatchedPaymentIds: [unmatched.id],
      excludedPaymentIds: [],
      paymentDecisions: new Map(),
      links: [],
    } as IdentityGraph
    const resolution = {
      outcomes: [
        {
          cluster: graph.clusters[0]!,
          state: 'committed',
          stateConnectionId: null,
          expectedValueBase: 100,
          expectedValueConnectionId: null,
          payments: [
            { record: matched, clusterId: 'oc1', amountBase: 100, attribution: undefined },
            { record: partial, clusterId: 'oc1', amountBase: 80, attribution: undefined },
          ],
          refunds: [],
          attribution: undefined,
        },
      ],
      payments: [],
      refunds: [],
      currencyMismatches: [],
      conflicts: [],
    } as Resolution

    const projected = projectReconciliation(graph, resolution)
    expect(projected.matched).toBe(1)
    expect(projected.partial).toBe(1)
    expect(projected.unmatched).toBe(1)
  })
})
