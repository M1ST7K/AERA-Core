import {
  buildEnvelope,
  presentFieldsOf,
  readString,
  type NormalizedEnvelope,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import { createMockConnector, money } from './base'
import type { FakeProvider } from './fake-provider'

export const MOCK_COMMERCE_KEY = 'mock-commerce'
export const MOCK_COMMERCE_ORDER_STATUSES = [
  'NEW',
  'WAITING',
  'PAID',
  'SHIPPED',
  'DONE',
  'CANCELLED',
  'RETURNED',
] as const

/** Mock B: an order/payment ERP-like model, structurally different from Mock A (blueprint §109). */
export function createMockCommerceConnector(provider: FakeProvider) {
  return createMockConnector(
    {
      key: MOCK_COMMERCE_KEY,
      displayName: 'Mock Commerce',
      version: '1.0.0',
      categories: ['erp', 'orders', 'payments'],
      emits: ['customer', 'order', 'payment', 'product_or_service'],
      capabilities: defineCapabilities({
        customers: true,
        orders: true,
        outcomes: true,
        payments: true,
        products: true,
        expectedValue: true,
        verifiedRevenue: true,
        webhooks: true,
        polling: true,
        historicalSync: true,
        incrementalSync: true,
        customStatuses: true,
      }),
      schema: [
        { providerEntityType: 'counterparty', fields: ['label'] },
        { providerEntityType: 'product', fields: ['label'] },
        {
          providerEntityType: 'order',
          fields: [
            'state',
            'sum',
            'currency',
            'counterparty_id',
            'product_id',
            'external_code',
            'purchase_id',
          ],
          statuses: [...MOCK_COMMERCE_ORDER_STATUSES],
        },
        {
          providerEntityType: 'payment_in',
          fields: ['sum', 'currency', 'order_id', 'counterparty_id', 'confirmed'],
        },
        {
          providerEntityType: 'payment_out',
          fields: ['sum', 'currency', 'order_id', 'counterparty_id', 'confirmed'],
        },
      ],
      normalizeRecord(envelope, payload): NormalizedEnvelope[] {
        const presentFields = presentFieldsOf(payload)
        const counterpartyId = readString(payload, 'counterparty_id')
        const customer = counterpartyId
          ? { providerEntityType: 'counterparty', providerEntityId: counterpartyId }
          : undefined

        switch (envelope.providerEntityType) {
          case 'counterparty':
            return [
              buildEnvelope(envelope, {
                canonicalType: 'customer',
                attributes: {
                  displayLabel: readString(payload, 'label') ?? `ERP ${envelope.providerEntityId}`,
                },
                presentFields,
              }),
            ]
          case 'product':
            return [
              buildEnvelope(envelope, {
                canonicalType: 'product_or_service',
                attributes: {
                  displayLabel: readString(payload, 'label') ?? envelope.providerEntityId,
                },
                presentFields,
              }),
            ]
          case 'order': {
            const expectedValue = money(payload, 'sum')
            const productId = readString(payload, 'product_id')
            const externalCode = readString(payload, 'external_code')
            const purchaseId = readString(payload, 'purchase_id')
            return [
              buildEnvelope(envelope, {
                canonicalType: 'order',
                attributes: expectedValue ? { expectedValue } : {},
                nativeStatus: readString(payload, 'state') ?? '',
                relations: {
                  ...(customer ? { customer } : {}),
                  ...(productId
                    ? { product: { providerEntityType: 'product', providerEntityId: productId } }
                    : {}),
                },
                identifiers: purchaseId ? [{ method: 'purchase_id', value: purchaseId }] : [],
                crossReferences: externalCode
                  ? [{ field: 'external_code', value: externalCode }]
                  : [],
                presentFields,
              }),
            ]
          }
          case 'payment_in':
          case 'payment_out': {
            const amount = money(payload, 'sum')
            if (!amount) return []
            const orderId = readString(payload, 'order_id')
            const refund = envelope.providerEntityType === 'payment_out'
            return [
              buildEnvelope(envelope, {
                canonicalType: 'payment',
                attributes: {
                  direction: refund ? 'refund' : 'incoming',
                  amount,
                  confirmed: payload.confirmed === true,
                },
                operation:
                  envelope.eventType === 'deleted'
                    ? 'deleted'
                    : refund
                      ? 'refunded'
                      : 'payment_recorded',
                relations: {
                  ...(customer ? { customer } : {}),
                  ...(orderId
                    ? { outcome: { providerEntityType: 'order', providerEntityId: orderId } }
                    : {}),
                },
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
