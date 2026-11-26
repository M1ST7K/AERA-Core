import { createRawEnvelope, MissingFieldError, type RawConnectorEvent } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { createGenericWebhookConnector } from './index'

const connector = createGenericWebhookConnector({ entityTypes: ['payment'] })
const normalize = (payload: Record<string, unknown>) => {
  const event: RawConnectorEvent = {
    providerEventId: 'e-1',
    providerEntityType: 'payment',
    providerEntityId: 'P-1',
    eventType: 'created',
    occurredAt: '2026-11-20T11:00:00.000Z',
    payload,
  }
  const envelope = createRawEnvelope({
    id: 'raw-1',
    workspaceId: 'ws',
    connectionId: 'conn',
    providerKey: connector.key,
    providerVersion: '1',
    connectorVersion: connector.version,
    mappingVersion: null,
    event,
    receivedAt: '2026-11-20T11:00:00.000Z',
  })
  return connector.normalize({ envelope, payload })
}

describe('generic webhook payment without a currency', () => {
  it('is reported as a missing currency, not dropped', async () => {
    for (const payload of [
      { amount_minor: 10_000 },
      { amount: '100,50' },
      { amount: 5, currency: ' ' },
    ])
      await expect(normalize(payload)).rejects.toMatchObject({
        name: 'MissingFieldError',
        field: 'currency',
        canonicalType: 'payment',
      })
    await expect(normalize({ amount_minor: 10_000 })).rejects.toBeInstanceOf(MissingFieldError)
  })

  it('still records a payment with a currency, and ignores one with no amount at all', async () => {
    await expect(normalize({ amount_minor: 10_000, currency: 'rub' })).resolves.toMatchObject([
      {
        canonicalType: 'payment',
        attributes: { amount: { amountMinor: 10_000, currency: 'RUB' } },
      },
    ])
    await expect(normalize({ status: 'paid' })).resolves.toEqual([])
  })
})
