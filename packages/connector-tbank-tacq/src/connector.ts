import { createHash } from 'node:crypto'
import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  sha256,
  type ConnectorContext,
  type ConnectorDefinition,
  type RawConnectorEvent,
  type SyncBatch,
} from '@aera/connector-sdk'
import { defineCapabilities, type ErrorCode } from '@aera/domain'
import { TBankTacqError, TBankTacqReader, type TBankTransport } from './reader'

export const TBANK_TACQ_KEY = 'tbank-tacq'
export const TBANK_TACQ_VERSION = '0.1.0'
const DAY = 24 * 60 * 60 * 1_000
const PUBLISH_LAG = 2 * 60 * 60 * 1_000
const REREAD = 6 * 60 * 60 * 1_000
const TERMINAL = /^[A-Za-z0-9_-]{1,128}$/
const CURRENCY = /^[A-Z]{3}$/

export type TBankTacqConfig = {
  terminalKey: string
  /** Merchant-verified account currency. Never inferred from the settlement amount. */
  currency: string
}

export function parseTBankTacqConfig(raw: Readonly<Record<string, unknown>>): TBankTacqConfig {
  const terminalKey = raw['terminalKey']
  const currency = raw['currency']
  if (
    typeof terminalKey !== 'string' || !TERMINAL.test(terminalKey) ||
    typeof currency !== 'string' || !CURRENCY.test(currency)
  ) throw new ConnectorError('VALIDATION_FAILED', 'Invalid T-Business acquiring source config')
  return { terminalKey, currency }
}

const CAPABILITIES = defineCapabilities({
  payments: true,
  polling: true,
  historicalSync: true,
  incrementalSync: true,
  verifiedRevenue: true,
})

type Cursor = { v: 1; phase: 'scan' | 'idle'; from: string }

function cursorOf(raw: string | null, ctx: ConnectorContext): Cursor {
  if (!raw) return {
    v: 1,
    phase: 'scan',
    from: new Date(Math.floor(Date.parse(ctx.historyFrom) / 1000) * 1000).toISOString(),
  }
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch {
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Invalid T-Business acquiring cursor')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Invalid T-Business acquiring cursor')
  const state = parsed as Record<string, unknown>
  if (state['v'] !== 1 || !['scan', 'idle'].includes(String(state['phase'])) ||
    typeof state['from'] !== 'string' || !Number.isFinite(Date.parse(state['from'])) ||
    Date.parse(state['from']) % 1000 !== 0 ||
    Date.parse(state['from']) > ctx.now().getTime())
    throw new ConnectorError('SYNC_CURSOR_INVALID', 'Invalid T-Business acquiring cursor')
  return state as Cursor
}

const bankError = (error: unknown): ConnectorError => {
  if (error instanceof ConnectorError) return error
  if (error instanceof TBankTacqError) {
    const map: Record<TBankTacqError['code'], ErrorCode> = {
      INVALID_INPUT: 'VALIDATION_FAILED',
      SCHEMA_CHANGED: 'PROVIDER_SCHEMA_CHANGED',
      INCOMPLETE_WINDOW: 'SYNC_PARTIAL',
      AUTH_INVALID: 'AUTH_INVALID',
      AUTH_SCOPE_MISSING: 'AUTH_SCOPE_MISSING',
      RATE_LIMITED: 'RATE_LIMITED',
      PROVIDER_UNAVAILABLE: 'PROVIDER_UNAVAILABLE',
    }
    return new ConnectorError(map[error.code], error.message)
  }
  return new ConnectorError('PROVIDER_UNAVAILABLE', 'T-Business acquiring unavailable')
}

/**
 * Independent merchant source, never the T-Bank billing credentials of AERA itself.
 * Activation must store the owner-provided T-API token in the tenant credential vault
 * and reserve a provider-attested terminal source identity. No write API is exposed.
 */
export function createTBankTacqConnector(
  config: TBankTacqConfig,
  options: { transport?: TBankTransport; now?: () => number; wait?: (ms: number) => Promise<void> } = {},
): ConnectorDefinition {
  // Scoped to one connection/terminal instance; a credential rotation resets the reader.
  let activeToken: string | null = null
  let activeGate: ConnectorContext['scopedRequestGate'] | undefined
  let reader: TBankTacqReader | null = null
  let attested = false
  const client = (ctx: ConnectorContext): TBankTacqReader => {
    const token = ctx.credentials['token']
    if (typeof token !== 'string' || !token.trim())
      throw new ConnectorError('AUTH_INVALID', 'T-Business token is unavailable')
    // The probe and the worker may have different runtime contexts. Recreate
    // the client if the distributed gate changes, never retain a probe-only
    // unthrottled client when it is later used by the worker.
    if (!reader || activeToken !== token || activeGate !== ctx.scopedRequestGate) {
      activeToken = token
      activeGate = ctx.scopedRequestGate
      const scopeHash = createHash('sha256').update('tbank-tacq:' + token).digest('hex')
      const gate = ctx.scopedRequestGate
        ? (send: () => Promise<Response>) => ctx.scopedRequestGate!(scopeHash, 1_100, send)
        : undefined
      reader = new TBankTacqReader(
        token,
        options.transport,
        options.now ?? (() => ctx.now().getTime()),
        options.wait,
        gate,
      )
      attested = false
    }
    return reader
  }
  const owned = async (ctx: ConnectorContext): Promise<TBankTacqReader> => {
    const current = client(ctx)
    if (!attested) {
      const terminals = await current.listTerminals()
      if (!terminals.some((terminal) => terminal.key === config.terminalKey))
        throw new ConnectorError('AUTH_SCOPE_MISSING', 'Selected terminal is not authorized')
      attested = true
    }
    return current
  }

  const scan = async (ctx: ConnectorContext, cursor: string | null): Promise<SyncBatch> => {
    try {
      const last = cursorOf(cursor, ctx)
      // The sync context derives historyFrom from the clock, with milliseconds. The bank reads
      // whole seconds, so round up: never read before the entitlement window.
      const earliest = Math.ceil(Date.parse(ctx.historyFrom) / 1000) * 1000
      const from = last.phase === 'idle'
        ? Math.max(earliest, Date.parse(last.from) - REREAD)
        : Math.max(earliest, Date.parse(last.from))
      const until = Math.floor((ctx.now().getTime() - PUBLISH_LAG) / 1000) * 1000
      if (until <= from) return {
        events: [],
        nextCursor: JSON.stringify({ v: 1, phase: 'idle', from: new Date(Math.max(from, until)).toISOString() }),
        hasMore: false,
      }
      const end = Math.min(from + DAY, until)
      const batch = await (await owned(ctx)).readOperations(
        config.terminalKey, new Date(from), new Date(end),
      )
      if (batch.coverage !== 'complete_window')
        throw new ConnectorError('SYNC_PARTIAL', 'Unconfirmed T-Business acquiring coverage')
      const events: RawConnectorEvent[] = batch.operations.map((entry) => {
        if (entry.kind === 'unknown') throw new ConnectorError(
          'PROVIDER_SCHEMA_CHANGED', 'Unrecognized T-Business acquiring operation kind',
        )
        if (entry.currency && entry.currency !== config.currency)
          throw new ConnectorError('CURRENCY_MISMATCH', 'Acquiring currency differs from configured currency')
        // The currency entered in the connection form is a user's assertion,
        // never provider evidence. If the operations API omits the currency,
        // preserve the event for review but do not count it as verified revenue.
        const currencyAttested = entry.currency !== null &&
          entry.currency === config.currency
        const confirmed = currencyAttested && (
          entry.providerStatus === 'Transaction' ||
          entry.providerStatus === 'Completed'
        )
        // An operation without provider-confirmed currency and final status is
        // visible but never counted as verified payment revenue.
        // No card PAN, payer name or receipt PII stored.
        const payload = {
          amountMinor: entry.amountMinor,
          direction: entry.kind === 'sale' ? 'incoming' : 'refund',
          currency: config.currency,
          confirmed,
          nativeStatus: entry.providerStatus,
        }
        return {
          providerEntityType: 'tacq_operation',
          providerEntityId: entry.id,
          eventType: 'snapshot',
          occurredAt: entry.transactionDate,
          providerVersion: sha256(JSON.stringify(payload)),
          payload,
        }
      })
      return {
        events,
        nextCursor: JSON.stringify({
          v: 1,
          phase: end < until ? 'scan' : 'idle',
          from: new Date(end).toISOString(),
        }),
        hasMore: end < until,
      }
    } catch (error) { throw bankError(error) }
  }

  return defineConnector({
    key: TBANK_TACQ_KEY,
    displayName: 'Т-Банк — торговый эквайринг',
    version: TBANK_TACQ_VERSION,
    categories: ['payments'],
    emits: ['payment'],
    authStrategy: { kind: 'static_token', fields: ['token'] },
    capabilities: CAPABILITIES,

    async testConnection(ctx) {
      try {
        const reader = await owned(ctx)
        // Listing the selected terminal proves membership, but not the separately
        // granted operations/get permission. A bounded, matured one-second read is
        // required before Core creates a paid-data source. Empty is a valid proof.
        const probeFrom = Math.floor((ctx.now().getTime() - DAY - PUBLISH_LAG) / 1000) * 1000
        await reader.readOperations(
          config.terminalKey,
          new Date(probeFrom),
          new Date(probeFrom + 1_000),
        )
        return {
          ok: true,
          accountDescriptor: config.terminalKey,
          capabilities: CAPABILITIES,
        }
      } catch (error) {
        const failure = bankError(error)
        return { ok: false, code: failure.code, message: failure.message }
      }
    },

    async startInitialSync(ctx) {
      if (!Number.isFinite(Date.parse(ctx.historyFrom)))
        throw new ConnectorError('VALIDATION_FAILED', 'Invalid source history start')
      return { cursor: null, historyFrom: ctx.historyFrom, resources: ['tacq_operation'] }
    },

    runIncrementalSync: scan,

    async normalize({ envelope, payload }) {
      if (envelope.providerEntityType !== 'tacq_operation') return []
      const amountMinor = payload['amountMinor']
      const currency = payload['currency']
      const direction = payload['direction']
      const confirmed = payload['confirmed']
      if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) ||
        amountMinor < 0 || typeof currency !== 'string' || !CURRENCY.test(currency) ||
        (direction !== 'incoming' && direction !== 'refund') || typeof confirmed !== 'boolean')
        throw new ConnectorError('NORMALIZATION_FAILED', 'Invalid acquiring payment evidence')
      return [
        buildEnvelope(envelope, {
          canonicalType: 'payment',
          attributes: { amount: { amountMinor, currency }, direction, confirmed },
          ...(typeof payload['nativeStatus'] === 'string'
            ? { nativeStatus: payload['nativeStatus'] }
            : {}),
          presentFields: ['amountMinor', 'currency', 'direction', 'confirmed'],
        }),
      ]
    },
  })
}
