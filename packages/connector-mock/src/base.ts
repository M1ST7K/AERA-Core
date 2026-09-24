import {
  ConnectorError,
  defineConnector,
  isConnectorError,
  verifyWebhookSignature,
  type ConnectorDefinition,
  type ConnectorManifest,
  type NormalizeInput,
  type NormalizedEnvelope,
  type RawConnectorEvent,
  type RawIngestionEnvelope,
} from '@aera/connector-sdk'
import type { ConnectorCapabilities } from '@aera/domain'
import type { FakeProvider } from './fake-provider'

type MockConnectorSpec = ConnectorManifest & {
  capabilities: ConnectorCapabilities
  schema: Array<{ providerEntityType: string; fields: string[]; statuses?: string[] }>
  normalizeRecord(
    envelope: RawIngestionEnvelope,
    payload: Record<string, unknown>,
  ): NormalizedEnvelope[]
}

export function createMockConnector(
  spec: MockConnectorSpec,
  provider: FakeProvider,
): ConnectorDefinition {
  const authenticate = (token: string | undefined) => {
    provider.authenticate(token)
    provider.call()
  }

  return defineConnector({
    key: spec.key,
    displayName: spec.displayName,
    version: spec.version,
    categories: spec.categories,
    emits: spec.emits,
    authStrategy: { kind: 'static_token', fields: ['accessToken'] },
    capabilities: spec.capabilities,

    async testConnection(ctx) {
      try {
        authenticate(ctx.credentials.accessToken)
        return {
          ok: true,
          accountDescriptor: provider.accountName,
          capabilities: spec.capabilities,
        }
      } catch (error) {
        if (isConnectorError(error)) return { ok: false, code: error.code, message: error.message }
        throw error
      }
    },

    async startInitialSync(ctx) {
      authenticate(ctx.credentials.accessToken)
      return {
        cursor: null,
        historyFrom: ctx.historyFrom,
        resources: spec.schema.map((s) => s.providerEntityType),
      }
    },

    async runIncrementalSync(ctx, cursor) {
      authenticate(ctx.credentials.accessToken)
      return provider.changesSince(cursor)
    },

    async reconcile(ctx, cursor) {
      authenticate(ctx.credentials.accessToken)
      return provider.snapshot(cursor)
    },

    async handleWebhook(ctx, request): Promise<RawConnectorEvent[]> {
      const secret = ctx.credentials.webhookSecret
      if (!secret)
        throw new ConnectorError('WEBHOOK_SIGNATURE_INVALID', 'No webhook secret configured')
      verifyWebhookSignature(secret, request)
      const body = JSON.parse(request.body) as {
        event_id: string
        kind: 'created' | 'updated' | 'deleted'
        entity_type: string
        entity_id: string
        version: number
        occurred_at: string
        data: Record<string, unknown>
      }
      return [
        {
          providerEventId: body.event_id,
          providerEntityType: body.entity_type,
          providerEntityId: body.entity_id,
          eventType: body.kind,
          occurredAt: body.occurred_at,
          providerVersion: String(body.version),
          payload: body.data,
        },
      ]
    },

    async getSchemaMetadata(ctx) {
      authenticate(ctx.credentials.accessToken)
      return {
        entities: spec.schema.map((s) => ({
          providerEntityType: s.providerEntityType,
          fields: s.fields.map((name) => ({ name, type: 'string' })),
          ...(s.statuses ? { statuses: s.statuses } : {}),
        })),
      }
    },

    async normalize({ envelope, payload }: NormalizeInput) {
      return spec.normalizeRecord(envelope, payload)
    },
  })
}

export function money(
  payload: Record<string, unknown>,
  amountKey: string,
  currencyKey = 'currency',
) {
  const amount = payload[amountKey]
  const currency = payload[currencyKey]
  if (typeof amount !== 'number' || typeof currency !== 'string') return undefined
  return { amountMinor: Math.round(amount), currency }
}
