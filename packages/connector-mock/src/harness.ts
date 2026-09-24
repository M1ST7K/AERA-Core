import type { ConnectorContext, ConnectorDefinition, RawConnectorEvent } from '@aera/connector-sdk'
import { createMockBookingConnector } from './booking'
import { createMockCommerceConnector } from './commerce'
import { createMockCrmConnector } from './crm'
import { FakeProvider } from './fake-provider'

const silentLogger = { info() {}, warn() {}, error() {} }

export function mockContext(
  provider: FakeProvider,
  overrides: Partial<ConnectorContext> & { token?: string } = {},
): ConnectorContext {
  const { token = 'valid-token', ...rest } = overrides
  return {
    workspaceId: 'ws-contract',
    connectionId: 'conn-contract',
    credentials: { accessToken: token, webhookSecret: provider.webhookSecret },
    config: {},
    historyFrom: '2026-01-01T00:00:00.000Z',
    now: () => new Date('2026-09-24T10:00:00.000Z'),
    logger: silentLogger,
    ...rest,
  }
}

type MockKind = 'crm' | 'commerce' | 'booking'

type KindSpec = {
  create(provider: FakeProvider): ConnectorDefinition
  seed(provider: FakeProvider, count: number): void
  mutable: { entityType: string; id: string; states: readonly string[]; statusField: string }
  samples: {
    unknownState: RawConnectorEvent
    missingOptional: RawConnectorEvent
    withMoney: RawConnectorEvent
  }
}

const at = '2026-09-01T10:00:00.000Z'
const sample = (
  providerEntityType: string,
  providerEntityId: string,
  payload: Record<string, unknown>,
): RawConnectorEvent => ({
  providerEntityType,
  providerEntityId,
  eventType: 'updated',
  occurredAt: at,
  providerVersion: '1',
  payload,
})

const SPECS: Record<MockKind, KindSpec> = {
  crm: {
    create: createMockCrmConnector,
    seed(provider, count) {
      for (let i = 0; i < count; i += 1) {
        provider.upsert('contact', `C${i}`, { label: `Контакт ${i}` }, { webhook: false })
        provider.upsert(
          'deal',
          `D${i}`,
          { status: 'new', price: 1_000_00, currency: 'RUB', contact_id: `C${i}` },
          { webhook: false },
        )
      }
    },
    mutable: {
      entityType: 'deal',
      id: 'D-mut',
      states: ['new', 'negotiation', 'contract', 'won'],
      statusField: 'status',
    },
    samples: {
      unknownState: sample('deal', 'D-x', {
        status: 'custom_stage_42',
        price: 500_00,
        currency: 'RUB',
      }),
      missingOptional: sample('deal', 'D-y', { status: 'new' }),
      withMoney: sample('deal', 'D-z', { status: 'won', price: 30_000_00, currency: 'RUB' }),
    },
  },
  commerce: {
    create: createMockCommerceConnector,
    seed(provider, count) {
      for (let i = 0; i < count; i += 1) {
        provider.upsert(
          'order',
          `O${i}`,
          { state: 'NEW', sum: 2_000_00, currency: 'RUB' },
          { webhook: false },
        )
        provider.upsert(
          'payment_in',
          `P${i}`,
          { sum: 2_000_00, currency: 'RUB', order_id: `O${i}`, confirmed: true },
          { webhook: false },
        )
      }
    },
    mutable: {
      entityType: 'order',
      id: 'O-mut',
      states: ['NEW', 'PAID', 'SHIPPED', 'DONE'],
      statusField: 'state',
    },
    samples: {
      unknownState: sample('order', 'O-x', {
        state: 'ON_HOLD_CUSTOM',
        sum: 100_00,
        currency: 'RUB',
      }),
      missingOptional: sample('order', 'O-y', { state: 'NEW' }),
      withMoney: sample('payment_in', 'P-z', {
        sum: 27_000_00,
        currency: 'RUB',
        order_id: 'O-z',
        confirmed: true,
      }),
    },
  },
  booking: {
    create: createMockBookingConnector,
    seed(provider, count) {
      for (let i = 0; i < count; i += 1) {
        provider.upsert('client', `K${i}`, { label: `Клиент ${i}` }, { webhook: false })
        provider.upsert(
          'appointment',
          `A${i}`,
          { status: 'booked', price: 3_500_00, currency: 'RUB', client_id: `K${i}` },
          { webhook: false },
        )
      }
    },
    mutable: {
      entityType: 'appointment',
      id: 'A-mut',
      states: ['booked', 'confirmed', 'arrived'],
      statusField: 'status',
    },
    samples: {
      unknownState: sample('appointment', 'A-x', {
        status: 'waitlisted',
        price: 100_00,
        currency: 'RUB',
      }),
      missingOptional: sample('appointment', 'A-y', { status: 'booked' }),
      withMoney: sample('appointment', 'A-z', {
        status: 'arrived',
        price: 4_000_00,
        currency: 'RUB',
      }),
    },
  },
}

export async function createMockHarness(kind: MockKind) {
  const provider = new FakeProvider({
    accountName: `contract-${kind}`,
    pageSize: 10,
    clock: () => new Date(at),
  })
  provider.issueToken('valid-token')
  provider.issueToken('expired-token', 'expired')
  provider.issueToken('revoked-token', 'revoked')
  const spec = SPECS[kind]
  const connector = spec.create(provider)
  let mutation = 0
  let tick = 0
  const nextAt = () => new Date(Date.parse(at) + (tick += 1) * 60_000).toISOString()

  const mutateRecord = (webhook: boolean) => {
    const state = spec.mutable.states[mutation % spec.mutable.states.length]!
    mutation += 1
    provider.upsert(
      spec.mutable.entityType,
      spec.mutable.id,
      { [spec.mutable.statusField]: state },
      { webhook, at: nextAt() },
    )
    return spec.mutable.id
  }

  return {
    connector,
    contexts: {
      valid: mockContext(provider),
      invalid: mockContext(provider, { token: 'unknown-token' }),
      expired: mockContext(provider, { token: 'expired-token' }),
      revoked: mockContext(provider, { token: 'revoked-token' }),
    },
    async seed() {
      spec.seed(provider, 12)
    },
    async mutate() {
      return mutateRecord(true)
    },
    async mutateSilently() {
      return mutateRecord(false)
    },
    async deleteOne() {
      provider.remove(spec.mutable.entityType, spec.mutable.id, { at: nextAt() })
      return spec.mutable.id
    },
    injectRateLimit: () => provider.injectRateLimit(),
    injectTransientFailure: () => provider.injectTransientFailure(),
    webhooks: { drain: async () => provider.drainWebhooks() },
    samples: spec.samples,
  }
}
