import {
  createRawEnvelope,
  type ConnectorContext,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  ZABOTA_PROJECTED_EVENT_TYPES,
  ZABOTA_SCAFFOLD_CAPABILITIES,
  createZabotaScaffoldConnector,
  toZabotaRawEvent,
} from './zabota-scaffold'

const ctx: ConnectorContext = {
  workspaceId: 'ws-zabota',
  connectionId: 'conn-zabota',
  credentials: {},
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

function envelope(event: RawConnectorEvent) {
  return createRawEnvelope({
    id: `raw-${event.providerEntityType}-${event.providerEntityId}`,
    workspaceId: ctx.workspaceId,
    connectionId: ctx.connectionId,
    providerKey: 'zabota-2',
    providerVersion: '0.1.0-scaffold',
    connectorVersion: '0.1.0-scaffold',
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

describe('Забота 2.0 fail-closed scaffold', () => {
  it('declares only publicly supported business capabilities and no revenue/write-back', () => {
    expect(ZABOTA_SCAFFOLD_CAPABILITIES).toMatchObject({
      appointments: true,
      bookings: true,
      campaigns: true,
      communications: true,
      nps: true,
      reputation: true,
      loyalty: true,
      payments: false,
      verifiedRevenue: false,
      patients: false,
      polling: false,
      incrementalSync: false,
      webhooks: false,
      writeBack: { createTask: false, updateEntity: false, createSegment: false },
    })
  })

  it('does not invent network auth or sync before the partner contract exists', async () => {
    const connector = createZabotaScaffoldConnector()
    await expect(connector.testConnection(ctx)).resolves.toMatchObject({
      ok: false,
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.startInitialSync(ctx)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
    await expect(connector.runIncrementalSync(ctx, null)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    })
  })

  it('drops patient PII, message bodies and clinical fields from projected events', () => {
    const event = toZabotaRawEvent({
      type: 'communication_delivery',
      id: 'delivery-1',
      updatedAt: '2026-10-31T10:00:00Z',
      channel: 'telegram',
      delivered: true,
      patientName: 'Sensitive Name',
      phone: '+79999999999',
      email: 'patient@example.test',
      messageBody: 'private body',
      diagnosis: 'private diagnosis',
      clinicalNote: 'private note',
    } as never)

    expect(event.payload).toEqual({
      source_event_id: 'delivery-1',
      channel: 'telegram',
      delivered: true,
    })
    expect(JSON.stringify(event.payload)).not.toMatch(
      /Sensitive Name|79999999999|patient@example|private body|diagnosis|clinical/i,
    )
  })

  it('rejects event types outside the approved projection vocabulary', () => {
    expect(ZABOTA_PROJECTED_EVENT_TYPES).not.toContain('diagnosis')
    expect(() =>
      toZabotaRawEvent({
        type: 'diagnosis',
        id: 'clinical-1',
        updatedAt: '2026-10-31T10:00:00Z',
      } as never),
    ).toThrowError(expect.objectContaining({ code: 'MAPPING_INVALID' }))
  })

  it('normalizes appointment confirmation evidence into booking status without guessing state', async () => {
    const connector = createZabotaScaffoldConnector()
    const event = toZabotaRawEvent({
      type: 'appointment_status',
      id: 'evt-1',
      appointmentId: 'appointment-42',
      updatedAt: '2026-10-31T10:00:00Z',
      status: 'provider-specific-confirmed',
    })
    const raw = envelope(event)
    const [normalized] = await connector.normalize({ envelope: raw, payload: event.payload })
    expect(normalized).toMatchObject({
      canonicalType: 'booking',
      canonicalExternalKey: 'appointment:appointment-42',
      nativeStatus: 'provider-specific-confirmed',
    })
  })

  it('keeps RFM/NPS/reputation/loyalty data as raw evidence until a canonical contract exists', async () => {
    const connector = createZabotaScaffoldConnector()
    for (const projected of [
      {
        type: 'rfm_segment' as const,
        id: 'rfm-1',
        updatedAt: '2026-10-31T10:00:00Z',
        rfmSegment: 'at_risk' as const,
      },
      { type: 'nps' as const, id: 'nps-1', updatedAt: '2026-10-31T10:00:00Z', score: 9 },
      {
        type: 'reputation' as const,
        id: 'rep-1',
        updatedAt: '2026-10-31T10:00:00Z',
        rating: 4.8,
      },
      {
        type: 'loyalty' as const,
        id: 'loyalty-1',
        updatedAt: '2026-10-31T10:00:00Z',
        loyaltyLevel: 'gold',
      },
    ]) {
      const event = toZabotaRawEvent(projected)
      const normalized = await connector.normalize({ envelope: envelope(event), payload: event.payload })
      expect(normalized).toEqual([])
    }
  })
})
