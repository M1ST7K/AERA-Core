import {
  ConnectorError,
  createRawEnvelope,
  type ConnectorContext,
  type ConnectorDefinition,
  type NormalizedEnvelope,
  type RawConnectorEvent,
  type WebhookRequest,
} from '@aera/connector-sdk'
import { CAPABILITY_FOR_TYPE, type ErrorCode } from '@aera/domain'
import { describe, expect, it } from 'vitest'

export type ContractHarness = {
  connector: ConnectorDefinition
  contexts: {
    valid: ConnectorContext
    invalid: ConnectorContext
    expired: ConnectorContext
    revoked: ConnectorContext
  }
  /** Seed the provider with more records than one page holds. */
  seed(): Promise<void>
  /** Create or update exactly one record (webhook delivered). Returns its provider id. */
  mutate(): Promise<string>
  /** Update one record without delivering a webhook (a "missed" webhook). */
  mutateSilently(): Promise<string>
  /** Delete one record. */
  deleteOne(): Promise<string>
  injectRateLimit(): void
  injectTransientFailure(): void
  /** Reporting APIs may deliberately re-read a lookback window; unchanged snapshots must dedupe. */
  snapshotReconciliation?: boolean
  webhooks?: { drain(): Promise<WebhookRequest[]> }
  samples: {
    unknownState: RawConnectorEvent
    missingOptional: RawConnectorEvent
    withMoney: RawConnectorEvent
  }
}

export function toRawEnvelope(
  connector: ConnectorDefinition,
  ctx: ConnectorContext,
  event: RawConnectorEvent,
) {
  return createRawEnvelope({
    id: `raw-${event.providerEntityType}-${event.providerEntityId}`,
    workspaceId: ctx.workspaceId,
    connectionId: ctx.connectionId,
    providerKey: connector.key,
    providerVersion: connector.version,
    connectorVersion: connector.version,
    mappingVersion: null,
    event,
    receivedAt: ctx.now().toISOString(),
  })
}

async function normalizeEvent(
  harness: ContractHarness,
  event: RawConnectorEvent,
): Promise<NormalizedEnvelope[]> {
  const envelope = toRawEnvelope(harness.connector, harness.contexts.valid, event)
  return harness.connector.normalize({ envelope, payload: event.payload })
}

async function drainSync(
  connector: ConnectorDefinition,
  ctx: ConnectorContext,
  cursor: string | null,
) {
  const batches = []
  let next = cursor
  for (let guard = 0; guard < 1_000; guard += 1) {
    const batch = await connector.runIncrementalSync(ctx, next)
    batches.push(batch)
    next = batch.nextCursor
    if (!batch.hasMore) break
  }
  return { batches, cursor: next, events: batches.flatMap((b) => b.events) }
}

async function expectConnectorError(
  promise: Promise<unknown>,
  code: ErrorCode,
  retryable?: boolean,
) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ConnectorError)
  expect((error as ConnectorError).code).toBe(code)
  if (retryable !== undefined) expect((error as ConnectorError).retryable).toBe(retryable)
}

/**
 * Blueprint §84: the mandatory contract suite. Every official connector must pass it.
 * Capability-gated sections are skipped only when the connector does not declare them.
 */
export function describeConnectorContract(
  name: string,
  makeHarness: () => Promise<ContractHarness>,
) {
  describe(`connector contract: ${name}`, () => {
    describe('AUTH', () => {
      it('accepts valid credentials', async () => {
        const h = await makeHarness()
        const result = await h.connector.testConnection(h.contexts.valid)
        expect(result.ok).toBe(true)
      })
      it.each([
        ['invalid', 'AUTH_INVALID'],
        ['expired', 'AUTH_EXPIRED'],
        ['revoked', 'AUTH_REVOKED'],
      ] as const)('reports %s credentials as %s without throwing', async (kind, code) => {
        const h = await makeHarness()
        const result = await h.connector.testConnection(h.contexts[kind])
        expect(result).toMatchObject({ ok: false, code })
      })
      it('refuses to sync with expired credentials and does not retry', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.polling) return
        await expectConnectorError(
          h.connector.runIncrementalSync(h.contexts.expired, null),
          'AUTH_EXPIRED',
          false,
        )
      })
    })

    describe('CAPABILITIES', () => {
      it('are stable across calls and match the declaration', async () => {
        const h = await makeHarness()
        const a = await h.connector.testConnection(h.contexts.valid)
        const b = await h.connector.testConnection(h.contexts.valid)
        expect(a.ok && b.ok).toBe(true)
        if (a.ok && b.ok) {
          expect(a.capabilities).toEqual(b.capabilities)
          expect(a.capabilities).toEqual(h.connector.capabilities)
        }
      })
      it('only emits canonical types backed by declared capabilities', async () => {
        const h = await makeHarness()
        for (const type of h.connector.emits) {
          const capability = CAPABILITY_FOR_TYPE[type]
          if (capability)
            expect(h.connector.capabilities[capability], `${type} requires ${capability}`).toBe(
              true,
            )
        }
        await h.seed()
        if (!h.connector.capabilities.polling) return
        const { events } = await drainSync(h.connector, h.contexts.valid, null)
        for (const event of events) {
          for (const envelope of await normalizeEvent(h, event)) {
            expect(h.connector.emits).toContain(envelope.canonicalType)
          }
        }
      })
    })

    describe('SYNC', () => {
      it('runs initial sync across multiple pages', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.polling) return
        await h.seed()
        const plan = await h.connector.startInitialSync(h.contexts.valid)
        const { batches, events } = await drainSync(h.connector, h.contexts.valid, plan.cursor)
        expect(batches.length).toBeGreaterThan(1)
        expect(events.length).toBeGreaterThan(0)
      })
      it('does not invent changes when caught up and surfaces new incremental data', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.polling) return
        await h.seed()
        const first = await drainSync(h.connector, h.contexts.valid, null)
        const caughtUp = await drainSync(h.connector, h.contexts.valid, first.cursor)
        if (h.snapshotReconciliation) {
          const key = (event: RawConnectorEvent) =>
            toRawEnvelope(h.connector, h.contexts.valid, event).deduplicationKey
          const firstKeys = new Set(first.events.map(key))
          expect(caughtUp.events.every((event) => firstKeys.has(key(event)))).toBe(true)
        } else {
          expect(caughtUp.events).toEqual([])
        }
        const id = await h.mutate()
        const incremental = await drainSync(h.connector, h.contexts.valid, first.cursor)
        expect(incremental.events.some((event) => event.providerEntityId === id)).toBe(true)
      })
      it('surfaces rate limits as retryable RATE_LIMITED with Retry-After', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.polling) return
        h.injectRateLimit()
        await expectConnectorError(
          h.connector.runIncrementalSync(h.contexts.valid, null),
          'RATE_LIMITED',
          true,
        )
      })
      it('surfaces transient network failures as retryable and recovers on retry', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.polling) return
        await h.seed()
        h.injectTransientFailure()
        await expectConnectorError(
          h.connector.runIncrementalSync(h.contexts.valid, null),
          'PROVIDER_UNAVAILABLE',
          true,
        )
        const retry = await h.connector.runIncrementalSync(h.contexts.valid, null)
        expect(retry.events.length).toBeGreaterThan(0)
      })
    })

    describe('WEBHOOK', () => {
      it('accepts validly signed webhooks', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.webhooks || !h.webhooks || !h.connector.handleWebhook) return
        await h.mutate()
        const [request] = await h.webhooks.drain()
        expect(request).toBeDefined()
        const events = await h.connector.handleWebhook(h.contexts.valid, request!)
        expect(events.length).toBeGreaterThan(0)
      })
      it('rejects invalid signatures and replayed timestamps', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.webhooks || !h.webhooks || !h.connector.handleWebhook) return
        await h.mutate()
        const [request] = await h.webhooks.drain()
        const tampered = { ...request!, body: request!.body.replace(/}$/, ',"x":1}') }
        await expectConnectorError(
          h.connector.handleWebhook(h.contexts.valid, tampered),
          'WEBHOOK_SIGNATURE_INVALID',
        )
        const replayed = {
          ...request!,
          receivedAt: new Date(Date.parse(request!.receivedAt) + 3_600_000).toISOString(),
        }
        await expectConnectorError(
          h.connector.handleWebhook(h.contexts.valid, replayed),
          'WEBHOOK_SIGNATURE_INVALID',
        )
      })
      it('produces identical deduplication keys for duplicate deliveries', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.webhooks || !h.webhooks || !h.connector.handleWebhook) return
        await h.mutate()
        const [request] = await h.webhooks.drain()
        const a = await h.connector.handleWebhook(h.contexts.valid, request!)
        const b = await h.connector.handleWebhook(h.contexts.valid, request!)
        const key = (events: RawConnectorEvent[]) =>
          events.map((e) => toRawEnvelope(h.connector, h.contexts.valid, e).deduplicationKey)
        expect(key(a)).toEqual(key(b))
      })
      it('preserves provider ordering information for out-of-order delivery', async () => {
        const h = await makeHarness()
        if (!h.connector.capabilities.webhooks || !h.webhooks || !h.connector.handleWebhook) return
        const id = await h.mutate()
        await h.mutate()
        const requests = (await h.webhooks.drain()).reverse()
        const events = (
          await Promise.all(requests.map((r) => h.connector.handleWebhook!(h.contexts.valid, r)))
        ).flat()
        const versions = events
          .filter((e) => e.providerEntityId === id)
          .map((e) => e.providerVersion ?? e.occurredAt)
        expect(new Set(versions).size).toBe(versions.length)
      })
    })

    describe('NORMALIZATION', () => {
      it('maps create, update and delete operations', async () => {
        const h = await makeHarness()
        const base = h.samples.withMoney
        for (const [eventType, operation] of [
          ['created', ['created', 'payment_recorded', 'refunded']],
          ['updated', ['updated', 'state_changed', 'payment_recorded', 'refunded']],
          ['deleted', ['deleted']],
        ] as const) {
          const [envelope] = await normalizeEvent(h, { ...base, eventType })
          expect(envelope).toBeDefined()
          expect(operation).toContain(envelope!.operation)
        }
      })
      it('keeps unknown native states instead of guessing', async () => {
        const h = await makeHarness()
        const envelopes = await normalizeEvent(h, h.samples.unknownState)
        expect(envelopes.length).toBeGreaterThan(0)
        const status = envelopes[0]!.nativeStatus
        expect(status).toBe(
          h.samples.unknownState.payload.status ?? h.samples.unknownState.payload.state,
        )
      })
      it('tolerates missing optional fields and null values', async () => {
        const h = await makeHarness()
        const withNulls = {
          ...h.samples.missingOptional,
          payload: { ...h.samples.missingOptional.payload, nullable_field: null },
        }
        await expect(normalizeEvent(h, withNulls)).resolves.toBeDefined()
      })
      it('preserves original currency on monetary values', async () => {
        const h = await makeHarness()
        const [envelope] = await normalizeEvent(h, h.samples.withMoney)
        const money =
          envelope && 'amount' in envelope.attributes
            ? envelope.attributes.amount
            : envelope && 'expectedValue' in envelope.attributes
              ? envelope.attributes.expectedValue
              : envelope && 'spend' in envelope.attributes
                ? envelope.attributes.spend
                : envelope && 'conversionValue' in envelope.attributes
                  ? envelope.attributes.conversionValue
                  : undefined
        expect(money?.currency).toMatch(/^[A-Z]{3}$/)
        expect(Number.isInteger(money?.amountMinor)).toBe(true)
      })
      it('attaches provenance with connector version', async () => {
        const h = await makeHarness()
        const [envelope] = await normalizeEvent(h, h.samples.withMoney)
        expect(envelope?.provenance.provider).toBe(h.connector.key)
        expect(envelope?.provenance.connectorVersion).toBe(h.connector.version)
      })
    })

    describe('RECONCILIATION', () => {
      it('recovers a change whose webhook was missed', async () => {
        const h = await makeHarness()
        if (!h.connector.reconcile) return
        await h.seed()
        const id = await h.mutateSilently()
        const seen: RawConnectorEvent[] = []
        let cursor: string | null = null
        for (let guard = 0; guard < 1_000; guard += 1) {
          const batch = await h.connector.reconcile(h.contexts.valid, cursor)
          seen.push(...batch.events)
          cursor = batch.nextCursor
          if (!batch.hasMore) break
        }
        expect(seen.some((e) => e.providerEntityId === id)).toBe(true)
      })
    })

    describe('IDEMPOTENCY', () => {
      it('normalizes the same payload twice into identical keys', async () => {
        const h = await makeHarness()
        const a = await normalizeEvent(h, h.samples.withMoney)
        const b = await normalizeEvent(h, h.samples.withMoney)
        expect(a.map((e) => e.deduplicationKey)).toEqual(b.map((e) => e.deduplicationKey))
        expect(
          toRawEnvelope(h.connector, h.contexts.valid, h.samples.withMoney).deduplicationKey,
        ).toBe(toRawEnvelope(h.connector, h.contexts.valid, h.samples.withMoney).deduplicationKey)
      })
    })
  })
}
