import { createHash, timingSafeEqual } from 'node:crypto'
import {
  buildEnvelope,
  ConnectorError,
  defineConnector,
  sha256,
  type ConnectorContext,
  type ConnectorDefinition,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { defineCapabilities } from '@aera/domain'
import { createTBankTlsTransport } from '@aera/connector-tbank-tacq'

export const TBANK_EACQ_KEY = 'tbank-eacq'
export const TBANK_EACQ_VERSION = '0.1.0'
const READ_URL = 'https://securepay.tinkoff.ru/v2/GetState'
const TERMINAL = /^[A-Za-z0-9_-]{1,64}$/
const PAYMENT_ID = /^\d{1,20}$/
const TOKEN = /^[0-9a-f]{64}$/i
const MAX_BODY_BYTES = 16 * 1024
const STATUS = new Set([
  'NEW', 'FORM_SHOWED', 'DEADLINE_EXPIRED', 'AUTHORIZED', 'CONFIRMED',
  'PARTIAL_REVERSED', 'REVERSED', 'PARTIAL_REFUNDED', 'REFUNDED',
  'REJECTED', 'CANCELED', 'AUTH_FAIL',
])

/** Internet acquiring is a DIFFERENT merchant source from AERA subscription billing. */
export type TBankEacqConfig = { terminalKey: string }
export type TBankEacqTransport = (url: string, init: RequestInit) => Promise<Response>
/** Trusts the Russian root CA for these requests only; pinned to the bank's acquiring origin. */
const productionTransport: TBankEacqTransport = createTBankTlsTransport({
  origin: 'https://securepay.tinkoff.ru',
  timeoutMs: 7_000,
  maxResponseBytes: 64 * 1024,
})

const fail = (code: ConstructorParameters<typeof ConnectorError>[0]): never => {
  throw new ConnectorError(code, 'T-Bank internet acquiring access or data cannot be verified')
}
const obj = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return fail('PROVIDER_SCHEMA_CHANGED')
  return value as Record<string, unknown>
}
const primitive = (value: unknown): string | null =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value) : null

/** Official root primitive signature; nested Data/Receipt must not enter the token. */
export function merchantToken(payload: Readonly<Record<string, unknown>>, password: string): string {
  if (!password || password.length > 4_096) return fail('AUTH_INVALID')
  const fields = Object.entries(payload)
    .filter(([key, value]) =>
      key !== 'Token' && key !== 'Password' && primitive(value) !== null)
    .map(([key, value]) => [key, primitive(value)!] as const)
  fields.push(['Password', password])
  return createHash('sha256').update(
    fields.sort(([a], [b]) => a.localeCompare(b, 'en'))
      .map(([, value]) => value).join(''),
    'utf8',
  ).digest('hex')
}

/** Never accept an unverified callback, even when its PaymentId is well formed. */
export function verifyMerchantNotification(value: unknown, config: TBankEacqConfig, password: string): Record<string, unknown> {
  const body = obj(value)
  const supplied = body['Token']
  if (typeof supplied !== 'string' || !TOKEN.test(supplied) ||
    body['TerminalKey'] !== config.terminalKey)
    return fail('WEBHOOK_SIGNATURE_INVALID')
  const expected = merchantToken(body, password)
  if (!timingSafeEqual(Buffer.from(supplied.toLowerCase()), Buffer.from(expected)))
    return fail('WEBHOOK_SIGNATURE_INVALID')
  if (typeof body['PaymentId'] !== 'string' && typeof body['PaymentId'] !== 'number')
    return fail('PROVIDER_SCHEMA_CHANGED')
  if (!PAYMENT_ID.test(String(body['PaymentId']))) return fail('PROVIDER_SCHEMA_CHANGED')
  // A declined payment (REJECTED, AUTH_FAIL) is notified with Success=false. It is still a
  // signed, valid notification; the current state is reconciled through GetState below.
  if (typeof body['Status'] !== 'string' || !STATUS.has(body['Status']) ||
    typeof body['Success'] !== 'boolean')
    return fail('PROVIDER_SCHEMA_CHANGED')
  return body
}

/**
 * GetState answers HTTP 200 with Success=false and a bank ErrorCode. Only credential errors mean
 * the merchant must reconnect; anything else is a bank-side refusal that keeps its code.
 *
 * Known from T-Bank's error table (developer.tbank.ru/eacq/appendix/errors, unreachable during
 * the 2026-11 audit, so these are from memory and need a live check):
 *   204  wrong Token: the TerminalKey/Password pair does not match   -> AUTH_INVALID
 *   202  terminal blocked (guess: owner must re-enable it)           -> AUTH_INVALID
 *   501  terminal not found (guess)                                  -> AUTH_INVALID
 *   9999 bank internal error (guess: transient)                      -> PROVIDER_UNAVAILABLE
 * Seen in this repo's tests as business refusals: 309, 1051 (payment declined).
 */
const CREDENTIAL_ERRORS = new Set(['204', '202', '501'])
const TRANSIENT_ERRORS = new Set(['9999'])
function bankFailure(raw: unknown): never {
  const code = typeof raw === 'string' || typeof raw === 'number' ? String(raw) : ''
  if (CREDENTIAL_ERRORS.has(code)) return fail('AUTH_INVALID')
  if (TRANSIENT_ERRORS.has(code))
    throw new ConnectorError('PROVIDER_UNAVAILABLE', `T-Bank ErrorCode ${code}: bank unavailable`)
  // Only the numeric code leaves this boundary; the bank's Message/Details text never does.
  const safe = /^\d{1,8}$/.test(code) ? code : 'unknown'
  throw new ConnectorError('SYNC_FAILED', `T-Bank ErrorCode ${safe}: the bank refused the request`)
}

export function parseMerchantConfig(value: Readonly<Record<string, unknown>>): TBankEacqConfig {
  const terminalKey = value['terminalKey']
  if (typeof terminalKey !== 'string' || !TERMINAL.test(terminalKey))
    return fail('VALIDATION_FAILED')
  return { terminalKey }
}

type MerchantState = {
  paymentId: string
  status: string
  amountMinor: number
  orderId: string | null
  /** T-Bank GetState does not guarantee an authoritative paidAt value. */
  providerPaymentAt: string | null
}

export function createTBankEacqConnector(
  config: TBankEacqConfig,
  options: { transport?: TBankEacqTransport } = {},
): ConnectorDefinition {
  parseMerchantConfig(config)
  const transport = options.transport ?? productionTransport
  const capabilities = defineCapabilities({
    payments: true,
    webhooks: true,
    historicalSync: false,
    incrementalSync: false,
    // A signed event without a provider-certified financial timestamp
    // cannot be treated as period-accurate verified revenue.
    verifiedRevenue: false,
  })

  const state = async (ctx: ConnectorContext, paymentId: string): Promise<MerchantState> => {
    const password = ctx.credentials['merchantPassword']
    if (typeof password !== 'string' || password.length < 12 ||
      !PAYMENT_ID.test(paymentId)) return fail('AUTH_INVALID')
    const request: Record<string, unknown> = {
      TerminalKey: config.terminalKey,
      PaymentId: paymentId,
    }
    request['Token'] = merchantToken(request, password)
    let response: Response
    try {
      // Read-only POST to a fixed bank endpoint; NEVER Init/Confirm/Cancel.
      response = await transport(READ_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(request),
      })
    } catch {
      return fail('PROVIDER_UNAVAILABLE')
    }
    if (response.status === 429) return fail('RATE_LIMITED')
    if (response.status === 401 || response.status === 403) return fail('AUTH_INVALID')
    if (!response.ok) return fail('PROVIDER_UNAVAILABLE')
    // Content-Length can be missing or false (chunked response): limit the
    // actual stream BEFORE buffering JSON from the bank.
    if (Number(response.headers.get('content-length') ?? '0') > MAX_BODY_BYTES)
      return fail('PROVIDER_UNAVAILABLE')
    const stream = response.body?.getReader()
    if (!stream) return fail('PROVIDER_SCHEMA_CHANGED')
    const chunks: Buffer[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await stream.read().catch(() =>
        fail('PROVIDER_UNAVAILABLE'))
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_BODY_BYTES) {
        await stream.cancel().catch(() => undefined)
        return fail('PROVIDER_UNAVAILABLE')
      }
      chunks.push(Buffer.from(value))
    }
    const txt = Buffer.concat(chunks).toString('utf8')
    let body: Record<string, unknown>
    try { body = obj(JSON.parse(txt)) } catch { return fail('PROVIDER_SCHEMA_CHANGED') }
    if (body['Success'] !== true || String(body['ErrorCode'] ?? '') !== '0')
      return bankFailure(body['ErrorCode'])
    if (String(body['TerminalKey'] ?? '') !== config.terminalKey ||
      String(body['PaymentId'] ?? '') !== paymentId)
      return fail('PROVIDER_SCHEMA_CHANGED')
    const status = body['Status']
    const amount = body['Amount']
    if (typeof status !== 'string' || !STATUS.has(status) ||
      typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0)
      return fail('PROVIDER_SCHEMA_CHANGED')

    // PaymentDate is optional: do not manufacture a date when absent.
    // Only a provider-supplied timestamp can ever be a payment-period fact.
    const paidAtRaw = body['PaymentDate']
    const providerPaymentAt = typeof paidAtRaw === 'string' &&
      Number.isFinite(Date.parse(paidAtRaw)) &&
      /(?:Z|[+-]\d\d:\d\d)$/.test(paidAtRaw)
      ? new Date(paidAtRaw).toISOString() : null
    return {
      paymentId,
      status,
      amountMinor: amount,
      orderId: typeof body['OrderId'] === 'string' ? body['OrderId'] : null,
      providerPaymentAt,
    }
  }

  return defineConnector({
    key: TBANK_EACQ_KEY,
    displayName: 'Т-Банк — интернет-эквайринг',
    version: TBANK_EACQ_VERSION,
    categories: ['payments'],
    emits: ['payment'],
    authStrategy: { kind: 'static_token', fields: ['merchantPassword', 'proofPaymentId'] },
    capabilities,

    async testConnection(ctx) {
      const proofId = ctx.credentials['proofPaymentId']
      if (typeof proofId !== 'string' || !PAYMENT_ID.test(proofId))
        return { ok: false, code: 'AUTH_INVALID', message: 'Known merchant PaymentId required' }
      try {
        await state(ctx, proofId)
        return { ok: true, accountDescriptor: config.terminalKey, capabilities }
      } catch (error) {
        if (error instanceof ConnectorError)
          return { ok: false, code: error.code, message: error.message }
        return { ok: false, code: 'PROVIDER_UNAVAILABLE', message: 'T-Bank unavailable' }
      }
    },

    async startInitialSync(ctx) {
      return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
    },
    // T-Bank GetState cannot enumerate unknown PaymentIds. An empty poll
    // does NOT mean merchant history has been imported.
    async runIncrementalSync() {
      return { events: [], nextCursor: null, hasMore: false }
    },

    async handleWebhook(ctx, request): Promise<RawConnectorEvent[]> {
      if (Buffer.byteLength(request.body) > MAX_BODY_BYTES)
        return fail('VALIDATION_FAILED')
      const password = ctx.credentials['merchantPassword']
      if (typeof password !== 'string') return fail('WEBHOOK_SIGNATURE_INVALID')
      let data: unknown
      try { data = JSON.parse(request.body) } catch { return fail('VALIDATION_FAILED') }
      const notification = verifyMerchantNotification(data, config, password)
      const paymentId = String(notification['PaymentId'])
      // A duplicate or out-of-order signed notification is NOT authoritative
      // state. Reconcile the current status through the bank before ingestion.
      const latest = await state(ctx, paymentId)
      const confirmed = latest.status === 'CONFIRMED' && latest.amountMinor > 0 &&
        latest.providerPaymentAt !== null
      // GetState.Amount after a partial/full refund can mean the *remaining*
      // captured amount (or zero), NOT the amount returned to the buyer.
      // Preserve the state but never report remaining balance as refund money.
      const isRefundState = ['REFUNDED', 'PARTIAL_REFUNDED',
        'REVERSED', 'PARTIAL_REVERSED'].includes(latest.status)
      const payload: Record<string, unknown> = {
        amountMinor: isRefundState ? null : latest.amountMinor,
        remainingAmountMinor: isRefundState ? latest.amountMinor : null,
        currency: 'RUB',
        direction: isRefundState ? 'refund' : 'incoming',
        confirmed,
        bankStatus: latest.status,
        timeEvidence: latest.providerPaymentAt ? 'provider' : 'observed_only',
        ...(latest.orderId ? { orderId: latest.orderId } : {}),
      }
      return [{
        providerEventId: sha256(paymentId + ':' + latest.status + ':' + latest.amountMinor),
        providerEntityType: 'eacq_payment',
        providerEntityId: paymentId,
        eventType: 'snapshot',
        // For un-dated notifications, this is observation time only and will
        // not be counted as verified revenue.
        occurredAt: latest.providerPaymentAt ?? request.receivedAt,
        providerVersion: sha256(JSON.stringify(payload)),
        payload,
      }]
    },

    async normalize({ envelope, payload }) {
      if (envelope.providerEntityType !== 'eacq_payment') return []
      const amountMinor = payload['amountMinor']
      const status = payload['bankStatus']
      const direction = payload['direction']
      const refundState = typeof status === 'string' &&
        ['REFUNDED', 'PARTIAL_REFUNDED', 'REVERSED', 'PARTIAL_REVERSED'].includes(status)
      if (typeof status !== 'string' || !STATUS.has(status) ||
        (direction !== 'incoming' && direction !== 'refund') ||
        typeof payload['confirmed'] !== 'boolean' ||
        (refundState !== (direction === 'refund')) ||
        (refundState ? amountMinor !== null :
          typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) ||
          amountMinor < 0) ||
        (payload['confirmed'] === true &&
          (status !== 'CONFIRMED' || payload['timeEvidence'] !== 'provider' ||
           typeof amountMinor !== 'number' || amountMinor <= 0)))
        return fail('NORMALIZATION_FAILED')
      return [buildEnvelope(envelope, {
        canonicalType: 'payment',
        attributes: {
          ...(refundState ? {} : { amount: { amountMinor: amountMinor as number, currency: 'RUB' } }),
          direction,
          confirmed: payload['confirmed'],
        },
        nativeStatus: status,
        presentFields: refundState
          ? ['direction', 'confirmed']
          : ['amountMinor', 'currency', 'direction', 'confirmed'],
      })]
    },
  })
}
