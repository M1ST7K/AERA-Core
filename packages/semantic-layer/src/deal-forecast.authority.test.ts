import type { CanonicalRecord } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { linkedDuplicates } from './deal-forecast'

function deal(id: string, connectionId: string): CanonicalRecord {
  return {
    id,
    workspaceId: 'ws',
    connectionId,
    canonicalType: 'opportunity',
    source: { providerEntityType: 'deal', providerEntityId: id },
    state: 'qualified',
    mappingVersion: 1,
    attributes: {
      funnelStage: {
        pipelineId: 'pipeline',
        stageId: 'offer',
        stageName: 'Offer',
        order: 1,
        observedAt: '2026-10-30T12:00:00.000Z',
        evidence: 'observed',
      },
    },
    relations: {},
    identifiers: [],
    crossReferences: [],
    presentFields: [],
    occurredAt: '2026-10-30T12:00:00.000Z',
    updatedAt: '2026-10-30T12:00:00.000Z',
    deleted: false,
    provenance: { provider: connectionId, connectorVersion: '1' },
  }
}

describe('linkedDuplicates outcome authority', () => {
  it('drops a singleton deal when its connection is excluded from outcome_state authority', () => {
    const crmDeal = deal('crm-open', 'crm')
    const graph = { clusters: [{ id: 'cluster-1', members: [crmDeal] }] } as never
    const policy = {
      workspaceId: 'ws',
      version: 1,
      confirmed: true,
      order: {
        customer_identity: ['crm'],
        outcome_state: ['erp'],
        expected_value: ['crm'],
        paid_revenue: [],
        product_data: [],
        web_source: [],
      },
    } as never

    const dropped = linkedDuplicates(graph, policy, new Set(['crm']))

    expect(dropped).toEqual(new Set(['crm-open']))
  })

  it('keeps a singleton deal when its connection is authoritative for outcome_state', () => {
    const crmDeal = deal('crm-open', 'crm')
    const graph = { clusters: [{ id: 'cluster-1', members: [crmDeal] }] } as never
    const policy = {
      workspaceId: 'ws',
      version: 1,
      confirmed: true,
      order: {
        customer_identity: ['crm'],
        outcome_state: ['crm'],
        expected_value: ['crm'],
        paid_revenue: [],
        product_data: [],
        web_source: [],
      },
    } as never

    const dropped = linkedDuplicates(graph, policy, new Set(['crm']))

    expect(dropped).toEqual(new Set())
  })
})
