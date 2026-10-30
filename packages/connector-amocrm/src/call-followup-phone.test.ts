import { createRawEnvelope, sha256, type ConnectorContext } from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import { createAmoConnector } from './connector'
import { FakeAmo, jwt } from './fake-amo'

const START = 1_790_000_000
const TOKEN = jwt({ exp: START + 3_600 })

it('amoCRM keeps only a normalized phone hash in raw and canonical contact data', async () => {
  const amo = new FakeAmo(START)
  amo.accepted.add(TOKEN)
  const at = amo.tick()
  amo.contacts.push({
    id: 2001,
    created_at: at,
    updated_at: at,
    custom_fields_values: [
      { field_code: 'PHONE', values: [{ value: '+7 (912) 345-67-89' }] },
    ],
  })
  const connector = createAmoConnector({
    config: { subdomain: 'acme', zone: 'amocrm.ru', currency: 'RUB' },
    transport: amo.transport,
  })
  const ctx: ConnectorContext = {
    workspaceId: 'ws',
    connectionId: 'conn',
    credentials: { accessToken: TOKEN },
    config: {},
    historyFrom: '2025-01-01T00:00:00.000Z',
    now: () => new Date(START * 1000),
    logger: { info() {}, warn() {}, error() {} },
  }

  let cursor: string | null = null
  let contact:
    | {
        providerEntityType: string
        providerEntityId: string
        eventType: string
        occurredAt: string
        providerVersion?: string
        payload: Record<string, unknown>
      }
    | undefined
  for (let i = 0; i < 5 && !contact; i += 1) {
    const batch = await connector.runIncrementalSync(ctx, cursor)
    contact = batch.events.find((event) => event.providerEntityType === 'contact') as typeof contact
    cursor = batch.nextCursor
    if (!batch.hasMore && !contact) break
  }
  expect(contact).toBeDefined()
  if (!contact) return

  const expected = sha256('79123456789')
  expect(contact.payload['phone_hash']).toBe(expected)
  expect(JSON.stringify(contact.payload)).not.toContain('912345')
  expect(JSON.stringify(contact.payload)).not.toContain('+7 (912)')

  const envelope = createRawEnvelope({
    id: 'raw_1',
    workspaceId: ctx.workspaceId,
    connectionId: ctx.connectionId,
    providerKey: connector.key,
    providerVersion: connector.version,
    connectorVersion: connector.version,
    mappingVersion: 1,
    event: {
      providerEntityType: contact.providerEntityType,
      providerEntityId: contact.providerEntityId,
      eventType: contact.eventType as 'created' | 'updated',
      occurredAt: contact.occurredAt,
      providerVersion: contact.providerVersion,
      payload: contact.payload,
    },
    receivedAt: '2026-10-30T12:00:00.000Z',
  })
  const [canonical] = await connector.normalize({ envelope, payload: contact.payload })
  expect(canonical?.crossReferences).toEqual([{ field: 'phone_hash', value: expected }])
})
