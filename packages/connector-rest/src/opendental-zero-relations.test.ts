import { createRawEnvelope, type ConnectorContext } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { FakeOpenDental } from './opendental.fake'
import { createOpenDentalConnector, projectOpenDentalRecord } from './opendental'

const ctx: ConnectorContext = {
  workspaceId: 'ws-opendental-zero',
  connectionId: 'conn-opendental-zero',
  credentials: { developerKey: 'valid-developer', customerKey: 'valid-customer' },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now: () => new Date('2026-10-31T12:00:00.000Z'),
  logger: { info() {}, warn() {}, error() {} },
}

describe('Open Dental zero foreign-key semantics', () => {
  it('does not create false staff/location/service relations for provider sentinel 0 values', async () => {
    const connector = createOpenDentalConnector({
      config: { pageSize: 100 },
      transport: new FakeOpenDental().transport,
    })
    const booking = projectOpenDentalRecord(
      'appointments',
      {
        AptNum: 1,
        PatNum: 2,
        ProvNum: 0,
        ClinicNum: 0,
        AppointmentTypeNum: 0,
        AptStatus: 'Scheduled',
        AptDateTime: '2026-11-01 10:00:00',
        DateTStamp: '2026-10-31 10:00:00',
      },
      ctx,
    ).find((event) => event.providerEntityType === 'appointment')!
    const envelope = createRawEnvelope({
      id: 'raw-opendental-zero',
      workspaceId: ctx.workspaceId,
      connectionId: ctx.connectionId,
      providerKey: 'opendental',
      providerVersion: '1.0.0',
      connectorVersion: '1.0.0',
      mappingVersion: null,
      event: booking,
      receivedAt: ctx.now().toISOString(),
    })
    const [normalized] = await connector.normalize({ envelope, payload: booking.payload })
    expect(normalized).toMatchObject({
      canonicalType: 'booking',
      relations: {
        customer: { providerEntityType: 'patient_ref', providerEntityId: '2' },
      },
    })
    expect(normalized?.relations).not.toHaveProperty('staff')
    expect(normalized?.relations).not.toHaveProperty('location')
    expect(normalized?.relations).not.toHaveProperty('product')
  })
})
