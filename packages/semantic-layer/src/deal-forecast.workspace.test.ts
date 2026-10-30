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
  capabilities: defineCapabilities({ opportunities: true, expectedValue: true }),
  health: { status: 'healthy' },
} as unknown as Connection

const erp = {
  id: 'erp',
  workspaceId: 'ws',
  kind: 'business',
  displayName: 'ERP',
  category: 'erp',
  capabilities: defineCapabilities({ orders: true, expectedValue: true }),
  health: { status: 'healthy' },
} as unknown as Connection

const tracking = {
  id: 'tracking',
  workspaceId: 'ws',
  kind: 'auxiliary',
  displayName: 'Tracking',
  category: 'analytics',
  capabilities: defineCapabilities({ webSessions: true }),
  health: { status: 'healthy' },
} as unknown as Connection

function authority(outcomeState: string[], expectedValue: string[]) {
  return {
    workspaceId: 'ws',
    version: 1,
    order: {
      customer_identity: ['crm', 'erp'],
      outcome_state: outcomeState,
      expected_value: expectedValue,
      paid_revenue: [],
      product_data: [],
      web_source: ['tracking'],
    },
    confirmed: true,
  }
}

function record(input: {
  id: string
  connectionId: string
  canonicalType: CanonicalRecord['canonicalType']
  providerEntityType: string
  providerEntityId: string
  state: CanonicalRecord['state']
  crossReferences?: CanonicalRecord['crossReferences']
  identifiers?: CanonicalRecord['identifiers']
  withFunnel?: boolean
  amountMinor?: number
  utmSource?: string
  occurredAt?: string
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
            expectedValue: { amountMinor: input.amountMinor ?? 100_000, currency: 'RUB' },
          }
        : {}),
      ...(input.utmSource ? { utm: { source: input.utmSource } } : {}),
    },
    relations: {},
    identifiers: input.identifiers ?? [],
    crossReferences: input.crossReferences ?? [],
    presentFields: [],
    occurredAt: input.occurredAt ?? '2026-10-20T12:00:00.000Z',
    updatedAt: '2026-10-29T12:00:00.000Z',
    deleted: false,
    provenance: { provider: input.connectionId, connectorVersion: '1' },
  }
}

const linkRule = {
  id: 'erp-order',
  workspaceId: 'ws',
  fromConnectionId: 'crm',
  field: 'erp_ref',
  toConnectionId: 'erp',
  toProviderEntityType: 'order',
  method: 'exact_external_id',
}

function history(won: number, lost: number): CanonicalRecord[] {
  return [
    ...Array.from({ length: won }, (_, index) =>
      record({
        id: `won-${index}`,
        connectionId: 'crm',
        canonicalType: 'opportunity',
        providerEntityType: 'deal',
        providerEntityId: `W-${index}`,
        state: 'completed',
        withFunnel: true,
      }),
    ),
    ...Array.from({ length: lost }, (_, index) =>
      record({
        id: `lost-${index}`,
        connectionId: 'crm',
        canonicalType: 'opportunity',
        providerEntityType: 'deal',
        providerEntityId: `L-${index}`,
        state: 'lost',
        withFunnel: true,
      }),
    ),
  ]
}

function repo(input: {
  connections: Connection[]
  records: CanonicalRecord[]
  linkRules?: unknown[]
  policy: ReturnType<typeof authority>
}) {
  return {
    workspaceId: 'ws',
    getWorkspace: async () => ({ baseCurrency: 'RUB' }),
    listConnections: async () => input.connections,
    listRecords: async () => input.records,
    listLinkRules: async () => input.linkRules ?? [],
    listPaymentDecisions: async () => [],
    getAuthority: async () => input.policy,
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

    const result = await dealForecastWorkspace(
      repo({
        connections: [crm, erp],
        records: [crmCopy, erpOrder],
        linkRules: [linkRule],
        policy: authority(['erp', 'crm'], ['crm', 'erp']),
      }) as never,
      { now: NOW },
    )

    expect(result.items).toEqual([])
    expect(result.totals.openDeals).toBe(0)
  })

  it('hands an authoritative open ERP order to the linked CRM copy that can actually be scored', async () => {
    const crmCopy = record({
      id: 'crm-open',
      connectionId: 'crm',
      canonicalType: 'opportunity',
      providerEntityType: 'deal',
      providerEntityId: 'D-2',
      state: 'qualified',
      crossReferences: [{ field: 'erp_ref', value: 'O-2' }],
      withFunnel: true,
      occurredAt: '2026-10-29T12:00:00.000Z',
    })
    const erpOrder = record({
      id: 'erp-open',
      connectionId: 'erp',
      canonicalType: 'order',
      providerEntityType: 'order',
      providerEntityId: 'O-2',
      state: 'qualified',
      withFunnel: true,
    })

    const result = await dealForecastWorkspace(
      repo({
        connections: [crm, erp],
        records: [...history(8, 2), crmCopy, erpOrder],
        linkRules: [linkRule],
        policy: authority(['erp', 'crm'], ['crm', 'erp']),
      }) as never,
      { now: NOW },
    )

    expect(result.items).toHaveLength(1)
    expect(result.items[0]).toMatchObject({ recordId: 'crm-open', probability: 0.75 })
  })

  it('resolves expected value independently from outcome-state authority', async () => {
    const crmCopy = record({
      id: 'crm-open',
      connectionId: 'crm',
      canonicalType: 'opportunity',
      providerEntityType: 'deal',
      providerEntityId: 'D-3',
      state: 'qualified',
      crossReferences: [{ field: 'erp_ref', value: 'O-3' }],
      withFunnel: true,
      amountMinor: 100_000,
      occurredAt: '2026-10-29T12:00:00.000Z',
    })
    const erpOrder = record({
      id: 'erp-open',
      connectionId: 'erp',
      canonicalType: 'order',
      providerEntityType: 'order',
      providerEntityId: 'O-3',
      state: 'qualified',
      withFunnel: true,
      amountMinor: 200_000,
    })

    const result = await dealForecastWorkspace(
      repo({
        connections: [crm, erp],
        records: [...history(8, 2), crmCopy, erpOrder],
        linkRules: [linkRule],
        policy: authority(['crm', 'erp'], ['erp', 'crm']),
      }) as never,
      { now: NOW },
    )

    expect(result.items[0]).toMatchObject({
      recordId: 'crm-open',
      probability: 0.75,
      amountMinor: 200_000,
      expectedMinor: 150_000,
    })
  })

  it('uses deterministic linked web-session attribution for historical and open deal channels', async () => {
    const records: CanonicalRecord[] = []
    const addOutcome = (id: string, source: 'ads' | 'referral', state: 'completed' | 'lost') => {
      const clientId = `client-${id}`
      records.push(
        record({
          id,
          connectionId: 'crm',
          canonicalType: 'opportunity',
          providerEntityType: 'deal',
          providerEntityId: id,
          state,
          withFunnel: true,
          identifiers: [{ method: 'analytics_client_id', value: clientId }],
        }),
        record({
          id: `session-${id}`,
          connectionId: 'tracking',
          canonicalType: 'web_session',
          providerEntityType: 'session',
          providerEntityId: `S-${id}`,
          state: null,
          identifiers: [{ method: 'analytics_client_id', value: clientId }],
          utmSource: source,
        }),
      )
    }
    for (let index = 0; index < 2; index += 1) addOutcome(`ads-won-${index}`, 'ads', 'completed')
    for (let index = 0; index < 8; index += 1) addOutcome(`ads-lost-${index}`, 'ads', 'lost')
    for (let index = 0; index < 8; index += 1)
      addOutcome(`ref-won-${index}`, 'referral', 'completed')
    for (let index = 0; index < 2; index += 1) addOutcome(`ref-lost-${index}`, 'referral', 'lost')

    const openClient = 'client-open'
    records.push(
      record({
        id: 'crm-open',
        connectionId: 'crm',
        canonicalType: 'opportunity',
        providerEntityType: 'deal',
        providerEntityId: 'D-open',
        state: 'qualified',
        withFunnel: true,
        identifiers: [{ method: 'analytics_client_id', value: openClient }],
        occurredAt: '2026-10-29T12:00:00.000Z',
      }),
      record({
        id: 'session-open',
        connectionId: 'tracking',
        canonicalType: 'web_session',
        providerEntityType: 'session',
        providerEntityId: 'S-open',
        state: null,
        identifiers: [{ method: 'analytics_client_id', value: openClient }],
        utmSource: 'ads',
      }),
    )

    const result = await dealForecastWorkspace(
      repo({
        connections: [crm, tracking],
        records,
        policy: authority(['crm'], ['crm']),
      }) as never,
      { now: NOW },
    )

    expect(result.items[0]).toMatchObject({ recordId: 'crm-open', probability: 0.25 })
    expect(result.items[0]!.factors.find((factor) => factor.code === 'channel')).toMatchObject({
      code: 'channel',
      channel: 'ads',
      rate: 0.25,
      closed: 10,
      multiplier: 0.5,
    })
  })
})
