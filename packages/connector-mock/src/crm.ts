import {
  buildEnvelope,
  presentFieldsOf,
  readString,
  type NormalizedEnvelope,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import { createMockConnector, money } from './base'
import type { FakeProvider } from './fake-provider'

export const MOCK_CRM_KEY = 'mock-crm'
export const MOCK_CRM_DEAL_STATUSES = ['new', 'negotiation', 'contract', 'won', 'lost'] as const
export const MOCK_CRM_LEAD_STATUSES = ['incoming', 'qualified', 'rejected'] as const

/** Mock A: a lead/deal CRM model (blueprint §109). */
export function createMockCrmConnector(provider: FakeProvider) {
  return createMockConnector(
    {
      key: MOCK_CRM_KEY,
      displayName: 'Mock CRM',
      version: '1.0.0',
      categories: ['crm', 'sales'],
      emits: ['customer', 'lead', 'opportunity'],
      capabilities: defineCapabilities({
        customers: true,
        leads: true,
        opportunities: true,
        outcomes: true,
        staff: true,
        expectedValue: true,
        webhooks: true,
        polling: true,
        historicalSync: true,
        incrementalSync: true,
        customFields: true,
        customStatuses: true,
      }),
      schema: [
        { providerEntityType: 'contact', fields: ['label'] },
        {
          providerEntityType: 'lead',
          fields: ['status', 'contact_id', 'aera_lead_id'],
          statuses: [...MOCK_CRM_LEAD_STATUSES],
        },
        {
          providerEntityType: 'deal',
          fields: ['status', 'price', 'currency', 'contact_id', 'lead_id', 'aera_lead_id'],
          statuses: [...MOCK_CRM_DEAL_STATUSES],
        },
      ],
      normalizeRecord(envelope, payload): NormalizedEnvelope[] {
        const presentFields = presentFieldsOf(payload)
        const contactId = readString(payload, 'contact_id')
        const customer = contactId
          ? { providerEntityType: 'contact', providerEntityId: contactId }
          : undefined
        const aeraLeadId = readString(payload, 'aera_lead_id')
        const identifiers = aeraLeadId
          ? [{ method: 'aera_lead_id' as const, value: aeraLeadId }]
          : []

        switch (envelope.providerEntityType) {
          case 'contact':
            return [
              buildEnvelope(envelope, {
                canonicalType: 'customer',
                attributes: {
                  displayLabel: readString(payload, 'label') ?? `CRM ${envelope.providerEntityId}`,
                },
                presentFields,
              }),
            ]
          case 'lead':
            return [
              buildEnvelope(envelope, {
                canonicalType: 'lead',
                attributes: {},
                nativeStatus: readString(payload, 'status') ?? '',
                relations: customer ? { customer } : {},
                identifiers,
                presentFields,
              }),
            ]
          case 'deal': {
            const leadId = readString(payload, 'lead_id')
            const expectedValue = money(payload, 'price')
            return [
              buildEnvelope(envelope, {
                canonicalType: 'opportunity',
                attributes: expectedValue ? { expectedValue } : {},
                nativeStatus: readString(payload, 'status') ?? '',
                relations: {
                  ...(customer ? { customer } : {}),
                  ...(leadId
                    ? { lead: { providerEntityType: 'lead', providerEntityId: leadId } }
                    : {}),
                },
                identifiers,
                presentFields,
              }),
            ]
          }
          default:
            return []
        }
      },
    },
    provider,
  )
}
