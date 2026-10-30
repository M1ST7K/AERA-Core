import { defineCapabilities, type CanonicalRecord, type Connection } from '@aera/domain'
import { describe, expect, it } from 'vitest'
import { dealForecastWorkspace } from './deal-forecast'

const NOW = new Date('2026-10-30T12:00:00.000Z')

const crm = {
  id: 'crm',
  workspaceId: 'ws',
  kind: 'business',
  displayName: 'Sales CRM',
  category: 'crm',
  capabilities: defineCapabilities({ opportunities: true }),
  health: { status: 'healthy' },
} as unknown as Connection

const erp = {
  id: 'erp',
  workspaceId: 'ws',
  kind: 'business',
  displayName: 'ERP',
  category: 'erp',
  capabilities: defineCapabilities({}),
  health: { status: 'healthy' },
} as unknown as Connection

function record(input: {
  id: string
  connectionId: string
  canonicalType: CanonicalRecord['canonicalType']
  providerEntityType: string
  providerEntityId: string
  state: CanonicalRecord['state']
  crossReferences?: CanonicalRecord['crossReferences']
  withFunnel?: boolean
}): CanonicalRecord {
  const funnelStage = input.withFunnel
    ? {
        pipelineId: 'pipeline',
        stageId: 'offer',
        stageName: 'Offer',
        order: 1,
        observedAt: '2026-10-29T12:00:00.000Z',
        evidence: 'observed' as const,
      }
    : undefined
  return {
    id: input.id,
    workspaceId: 'ws',
    connectionId: input.connectionId,
    canonicalType: input.canonicalType,
    source: {
      providerEntityType: input.providerEntityType,
      providerEntityId: input.providerEntityId,
    },
    state: input.state,
    mappingVersion: 1,
    attributes: {
      displayLabel: input.id,
      ...(funnelStage
        ? {
            funnelStage,
            stageHistory: [funnelStage],
            expectedValue: { amountMinor: 100_000, currency: 'RUB' },
          }
        : {}),
    },
    relations: {},
    identifiers: [],
    crossReferences: input.crossReferences ?? [],
    presentFields: [],
    occurredAt: '2026-10-20T12:00:00.000Z',
    updatedAt: '2026-10-29T12:00:00.000Z',
    deleted: false,
    provenance: { provider: input.connectionId, connectorVersion: '1' },
  }
}

describe('dealForecastWorkspace outcome authority', () => {
  it('does not forecast a stale CRM copy when an active non-CRM source says the linked outcome is closed', async () => {
    const crmCopy = record({
      id: 'crm-open',
      connectionId: 'crm',
      canonicalType: 'opportunity',
      providerEntityType: 'deal',
      providerEntityId: 'D-1',
      state: 'qualified',
      crossReferences: [{ field: 'erp_ref', value: 'O-1' }],
      withFunnel: true,
    })
    const erpOrder = record({
      id: 'erp-closed',
      connectionId: 'erp',
      canonicalType: 'order',
      providerEntityType: 'order',
      providerEntityId: 'O-1',
      state: 'completed',
    })
    const repo = {
      workspaceId: 'ws',
      getWorkspace: async () => ({ baseCurrency: 'RUB' }),
      listConnections: async () => [crm, erp],
      listRecords: async () => [crmCopy, erpOrder],
      listLinkRules: async () => [
        {
          id: 'erp-order',
          workspaceId: 'ws',
          fromConnectionId: 'crm',
          field: 'erp_ref',
          toConnectionId: 'erp',
          toProviderEntityType: 'order',
          method: 'exact_external_id',
        },
      ],
      listPaymentDecisions: async () => [],
      getAuthority: async () => ({
        workspaceId: 'ws',
        version: 1,
        order: { outcome_state: ['erp', 'crm'] },
        confirmed: true,
      }),
    }

    const result = await dealForecastWorkspace(repo as never, { now: NOW })

    expect(result.items).toEqual([])
    expect(result.totals.openDeals).toBe(0)
  })
})
