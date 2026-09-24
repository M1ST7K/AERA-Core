import {
  AERA_SIGNATURE_HEADER,
  AERA_TIMESTAMP_HEADER,
  signWebhookBody,
  type ConnectorContext,
  type RawConnectorEvent,
  type WebhookRequest,
} from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { createGenericWebhookConnector, type GenericEvent } from './index'

const secret = 'whsec_generic'
const now = new Date('2026-09-24T10:00:00.000Z')

function context(status?: string, withSecret = true): ConnectorContext {
  return {
    workspaceId: 'ws',
    connectionId: 'conn',
    credentials: {
      ...(withSecret ? { webhookSecret: secret } : {}),
      ...(status ? { status } : {}),
    },
    config: {},
    historyFrom: '2026-01-01T00:00:00.000Z',
    now: () => now,
    logger: { info() {}, warn() {}, error() {} },
  }
}

const sample = (
  entity: string,
  id: string,
  payload: Record<string, unknown>,
): RawConnectorEvent => ({
  providerEventId: `e-${id}`,
  providerEntityType: entity,
  providerEntityId: id,
  eventType: 'updated',
  occurredAt: '2026-09-01T00:00:00.000Z',
  payload,
})

describeConnectorContract('generic-webhook', async () => {
  const outbox: WebhookRequest[] = []
  let version = 0
  const send = (event: GenericEvent) => {
    const body = JSON.stringify(event)
    const ts = String(Math.floor(now.getTime() / 1000))
    outbox.push({
      headers: {
        [AERA_SIGNATURE_HEADER]: signWebhookBody(secret, ts, body),
        [AERA_TIMESTAMP_HEADER]: ts,
      },
      body,
      receivedAt: now.toISOString(),
    })
  }
  const mutate = async () => {
    version += 1
    send({
      event_id: `evt-${version}`,
      occurred_at: new Date(now.getTime() - 60_000 + version).toISOString(),
      entity_type: 'order',
      operation: 'updated',
      external_id: 'ORD-1',
      fields: { status: `S${version}`, amount_minor: 100_00, currency: 'RUB' },
    })
    return 'ORD-1'
  }
  return {
    connector: createGenericWebhookConnector({ entityTypes: ['customer', 'order', 'payment'] }),
    contexts: {
      valid: context(),
      invalid: context(undefined, false),
      expired: context('expired'),
      revoked: context('revoked'),
    },
    seed: async () => {},
    mutate,
    mutateSilently: mutate,
    deleteOne: async () => 'ORD-1',
    injectRateLimit: () => {},
    injectTransientFailure: () => {},
    webhooks: { drain: async () => outbox.splice(0, outbox.length) },
    samples: {
      unknownState: sample('order', 'O-x', {
        status: 'CUSTOM_42',
        amount_minor: 100,
        currency: 'RUB',
      }),
      missingOptional: sample('order', 'O-y', { status: 'NEW' }),
      withMoney: sample('payment', 'P-1', {
        amount_minor: 27_000_00,
        currency: 'rub',
        outcome_id: 'O-1',
        confirmed: true,
      }),
    },
  }
})
