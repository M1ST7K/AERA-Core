import {
  rawDeduplicationKey,
  type ConnectorContext,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { describe, expect, it } from 'vitest'
import {
  AMO_CONTACT_NORMALIZATION_REVISION,
  createAmoConnector,
} from './connector'
import { FakeAmo, jwt } from './fake-amo'

const START = 1_790_000_000
const TOKEN = jwt({ exp: START + 3_600 })
const now = () => new Date(START * 1000)

async function drain(
  run: (cursor: string | null) => Promise<{
    events: RawConnectorEvent[]
    nextCursor: string | null
    hasMore: boolean
  }>,
  cursor: string | null,
) {
  const events: RawConnectorEvent[] = []
  let next = cursor
  for (let i = 0; i < 20; i += 1) {
    const batch = await run(next)
    events.push(...batch.events)
    next = batch.nextCursor
    if (!batch.hasMore) break
  }
  return { events, cursor: next }
}

describe('amoCRM phone hash backfill', () => {
  it(
    're-emits an unchanged contact on reconciliation with a dedupe key different from legacy updated_at',
    async () => {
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
        pageSize: 10,
      })
      const ctx: ConnectorContext = {
        workspaceId: 'ws',
        connectionId: 'conn',
        credentials: { accessToken: TOKEN },
        config: {},
        historyFrom: '2025-01-01T00:00:00.000Z',
        now,
        logger: { info() {}, warn() {}, error() {} },
      }

      const initial = await drain((cursor) => connector.runIncrementalSync(ctx, cursor), null)
      const reconciled = await drain((cursor) => connector.reconcile(ctx, cursor), initial.cursor)
      const contact = reconciled.events.find(
        (event) => event.providerEntityType === 'contact' && event.providerEntityId === '2001',
      )

      expect(contact).toBeDefined()
      expect(contact!.providerVersion).toContain(AMO_CONTACT_NORMALIZATION_REVISION)
      expect(contact!.payload).toMatchObject({
        id: '2001',
        phone_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
      })
      expect(JSON.stringify(contact!.payload)).not.toContain('9123456789')

      const legacy: RawConnectorEvent = { ...contact!, providerVersion: String(at) }
      expect(rawDeduplicationKey(ctx.connectionId, contact!)).not.toBe(
        rawDeduplicationKey(ctx.connectionId, legacy),
      )
    },
  )
})
