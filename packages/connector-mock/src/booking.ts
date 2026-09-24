import {
  buildEnvelope,
  presentFieldsOf,
  readString,
  type NormalizedEnvelope,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import { createMockConnector, money } from './base'
import type { FakeProvider } from './fake-provider'

export const MOCK_BOOKING_KEY = 'mock-booking'
export const MOCK_BOOKING_STATUSES = [
  'booked',
  'confirmed',
  'arrived',
  'cancelled',
  'no_show',
] as const

const REFERENCE_TYPES = {
  service: 'product_or_service',
  specialist: 'staff_member',
  branch: 'location',
} as const

/** Mock C: an appointment/booking model with services, staff and branches. */
export function createMockBookingConnector(provider: FakeProvider) {
  return createMockConnector(
    {
      key: MOCK_BOOKING_KEY,
      displayName: 'Mock Booking',
      version: '1.0.0',
      categories: ['bookings'],
      emits: ['customer', 'booking', 'product_or_service', 'staff_member', 'location'],
      capabilities: defineCapabilities({
        customers: true,
        bookings: true,
        outcomes: true,
        services: true,
        products: true,
        staff: true,
        locations: true,
        expectedValue: true,
        webhooks: true,
        polling: true,
        historicalSync: true,
        incrementalSync: true,
      }),
      schema: [
        { providerEntityType: 'client', fields: ['label'] },
        { providerEntityType: 'service', fields: ['label'] },
        { providerEntityType: 'specialist', fields: ['label'] },
        { providerEntityType: 'branch', fields: ['label'] },
        {
          providerEntityType: 'appointment',
          fields: [
            'status',
            'price',
            'currency',
            'client_id',
            'service_id',
            'specialist_id',
            'branch_id',
            'aera_lead_id',
          ],
          statuses: [...MOCK_BOOKING_STATUSES],
        },
      ],
      normalizeRecord(envelope, payload): NormalizedEnvelope[] {
        const presentFields = presentFieldsOf(payload)
        const type = envelope.providerEntityType
        if (type === 'client') {
          return [
            buildEnvelope(envelope, {
              canonicalType: 'customer',
              attributes: {
                displayLabel: readString(payload, 'label') ?? `Client ${envelope.providerEntityId}`,
              },
              presentFields,
            }),
          ]
        }
        if (type in REFERENCE_TYPES) {
          return [
            buildEnvelope(envelope, {
              canonicalType: REFERENCE_TYPES[type as keyof typeof REFERENCE_TYPES],
              attributes: {
                displayLabel: readString(payload, 'label') ?? envelope.providerEntityId,
              },
              presentFields,
            }),
          ]
        }
        if (type !== 'appointment') return []

        const ref = (providerEntityType: string, key: string) => {
          const id = readString(payload, key)
          return id ? { providerEntityType, providerEntityId: id } : undefined
        }
        const relations = Object.fromEntries(
          Object.entries({
            customer: ref('client', 'client_id'),
            product: ref('service', 'service_id'),
            staff: ref('specialist', 'specialist_id'),
            location: ref('branch', 'branch_id'),
          }).filter(([, v]) => v !== undefined),
        )
        const expectedValue = money(payload, 'price')
        const aeraLeadId = readString(payload, 'aera_lead_id')
        return [
          buildEnvelope(envelope, {
            canonicalType: 'booking',
            attributes: expectedValue ? { expectedValue } : {},
            nativeStatus: readString(payload, 'status') ?? '',
            relations,
            identifiers: aeraLeadId ? [{ method: 'aera_lead_id', value: aeraLeadId }] : [],
            presentFields,
          }),
        ]
      },
    },
    provider,
  )
}
