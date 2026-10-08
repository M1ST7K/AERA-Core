import type { ConnectorContext } from '@aera/connector-sdk'
import { describeConnectorContract } from '@aera/connector-testkit'
import { createAmoConnector } from './connector'
import { FakeAmo, jwt } from './fake-amo'

const START = 1_790_000_000
const now = () => new Date(START * 1000)
const VALID = jwt({ exp: START + 86_400 * 365 })
const REVOKED = jwt({ exp: START + 86_400 * 365, jti: 'revoked' })
const EXPIRED = jwt({ exp: START - 60 })

const context = (token: string): ConnectorContext => ({
  workspaceId: 'ws',
  connectionId: 'conn',
  credentials: { accessToken: token },
  config: {},
  historyFrom: '2025-01-01T00:00:00.000Z',
  now,
  logger: { info() {}, warn() {}, error() {} },
})

describeConnectorContract('amoCRM', async () => {
  const amo = new FakeAmo(START)
  amo.accepted.add(VALID)
  const connector = createAmoConnector({
    config: { subdomain: 'demo', zone: 'amocrm.ru', currency: 'RUB' },
    transport: amo.transport,
    pageSize: 10,
  })
  const lead = (status: string, extra: Record<string, unknown> = {}) => ({
    providerEntityType: 'lead',
    providerEntityId: '777',
    eventType: 'updated' as const,
    occurredAt: '2026-09-01T10:00:00.000Z',
    providerVersion: '1788000000',
    payload: { id: '777', status, created_at: 1_788_000_000, updated_at: 1_788_000_000, ...extra },
  })
  return {
    connector,
    contexts: {
      valid: context(VALID),
      invalid: context('not-a-token'),
      expired: context(EXPIRED),
      revoked: context(REVOKED),
    },
    async seed() {
      for (let i = 0; i < 3; i += 1) amo.users.push({ id: 501 + i, name: `Менеджер ${i + 1}` })
      for (let i = 0; i < 12; i += 1) {
        const at = amo.tick()
        amo.contacts.push({ id: 2_001 + i, created_at: at, updated_at: at })
      }
      for (let i = 0; i < 25; i += 1) amo.addLead({ price: 10_000 + i })
    },
    async mutate() {
      const row = amo.leads[0] ?? amo.addLead()
      return String(amo.updateLead(row.id, { status_id: 12 }).id)
    },
    async mutateSilently() {
      const row = amo.leads[1] ?? amo.addLead()
      return String(amo.updateLead(row.id, { price: 99_000 }).id)
    },
    async deleteOne() {
      const row = amo.leads.pop() ?? amo.addLead()
      return String(row.id)
    },
    injectRateLimit: () => amo.injectRateLimit(),
    injectTransientFailure: () => amo.injectTransientFailure(),
    samples: {
      unknownState: lead('1:999'),
      missingOptional: lead('1:11'),
      withMoney: lead('1:142', { price: 48_500, currency: 'RUB', contact_id: '2001' }),
    },
  }
})
