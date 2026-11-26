import { createHash, timingSafeEqual } from 'node:crypto'
import { createTBankTlsTransport } from './tbank-transport'

export type TBankPaymentState = 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled'

export type TBankPayment = {
  id: string
  orderId: string
  providerStatus: string
  state: TBankPaymentState
  amountMinor: number
  currency: 'RUB'
  paid: boolean
  paidAt: string | null
  confirmationUrl: string | null
}

/** 54-FZ receipt settings. Taxation and VAT are the merchant's legal facts, never defaults. */
export const TBANK_TAXATIONS = ['osn', 'usn_income', 'usn_income_outcome', 'esn', 'patent'] as const
export const TBANK_VATS = ['none', 'vat0', 'vat5', 'vat7', 'vat10', 'vat20', 'vat22'] as const
export type TBankReceiptConfig = {
  taxation: (typeof TBANK_TAXATIONS)[number]
  vat: (typeof TBANK_VATS)[number]
}

export type TBankReceiptInput = {
  email: string
  itemName: string
}

export type TBankCancellation = {
  paymentId: string
  orderId: string
  providerStatus: string
  state: TBankPaymentState
  originalAmountMinor: number
  newAmountMinor: number
}

export type TBankConfig = {
  terminalKey: string
  password: string
  receipt?: TBankReceiptConfig
  notificationUrl?: string
  successUrl?: string
  failUrl?: string
  apiBaseUrl?: string
}

export type TBankTransport = (url: string, init: RequestInit) => Promise<Response>

export class TBankApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'TBankApiError'
  }
}

const asRecord = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('T-Bank response must be an object')
  return value as Record<string, unknown>
}

const requiredString = (value: Record<string, unknown>, key: string): string => {
  const field = value[key]
  if ((typeof field !== 'string' && typeof field !== 'number') || String(field).length === 0)
    throw new Error(`T-Bank response is missing ${key}`)
  return String(field)
}

function assertHttps(value: string, label: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error(`${label} must be absolute HTTPS without credentials`)
  return url.href
}

function primitiveTokenValue(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return String(value)
  return null
}

/** T-Bank token: root primitive values + Password, alphabetic keys, concatenated, SHA-256. */
export function tbankToken(payload: Readonly<Record<string, unknown>>, password: string): string {
  if (!password) throw new Error('T-Bank password is required')
  const fields = new Map<string, string>()
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'Token' || key === 'Password') continue
    const primitive = primitiveTokenValue(value)
    if (primitive !== null) fields.set(key, primitive)
  }
  fields.set('Password', password)
  const source = [...fields.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'en'))
    .map(([, value]) => value)
    .join('')
  return createHash('sha256').update(source, 'utf8').digest('hex')
}

export function verifyTBankToken(
  payload: Readonly<Record<string, unknown>>,
  password: string,
): boolean {
  const supplied = payload['Token']
  if (typeof supplied !== 'string' || !/^[0-9a-f]{64}$/i.test(supplied)) return false
  const expected = tbankToken(payload, password)
  const left = Buffer.from(supplied.toLowerCase(), 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

export function normalizeTBankStatus(status: string): TBankPaymentState {
  if (status === 'CONFIRMED') return 'succeeded'
  if (status === 'AUTHORIZED') return 'waiting_for_capture'
  if (
    [
      'REJECTED',
      'CANCELED',
      'REVERSED',
      'PARTIAL_REVERSED',
      'REFUNDED',
      'PARTIAL_REFUNDED',
      'AUTH_FAIL',
      'DEADLINE_EXPIRED',
    ].includes(status)
  )
    return 'canceled'
  return 'pending'
}

function parsePayment(value: unknown, options: { allowZeroAmount?: boolean } = {}): TBankPayment {
  const object = asRecord(value)
  if (object['Success'] !== true || String(object['ErrorCode'] ?? '') !== '0') {
    const message = [object['Message'], object['Details']]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .join(': ')
    throw new TBankApiError(
      200,
      String(object['ErrorCode'] ?? 'provider_error'),
      message || 'T-Bank request failed',
    )
  }
  const amount = Number(object['Amount'])
  // GetState reports Amount=0 after a full refund; Init must always carry a positive amount.
  if (!Number.isSafeInteger(amount) || amount < 0 || (amount === 0 && !options.allowZeroAmount))
    throw new Error('T-Bank amount must be a positive integer number of kopecks')
  const providerStatus = requiredString(object, 'Status')
  const state = normalizeTBankStatus(providerStatus)
  const paymentUrl = object['PaymentURL']
  const confirmationUrl =
    typeof paymentUrl === 'string' && paymentUrl.length > 0
      ? assertHttps(paymentUrl, 'T-Bank PaymentURL')
      : null
  return {
    id: requiredString(object, 'PaymentId'),
    orderId: requiredString(object, 'OrderId'),
    providerStatus,
    state,
    amountMinor: amount,
    currency: 'RUB',
    paid: state === 'succeeded',
    // GetState does not provide an authoritative capture timestamp. The server records the
    // verified receipt time when applying a CONFIRMED state.
    paidAt: null,
    confirmationUrl,
  }
}

/** A gateway error (502 HTML, empty body) keeps its HTTP status instead of a schema error. */
function cancelResponse(httpStatus: number, body: unknown): Record<string, unknown> {
  if (body !== null && typeof body === 'object' && !Array.isArray(body))
    return body as Record<string, unknown>
  if (httpStatus >= 200 && httpStatus < 300) return asRecord(body)
  throw new TBankApiError(httpStatus, 'provider_error', 'T-Bank cancel failed')
}

export type TBankNotification = {
  paymentId: string
  orderId: string
  amountMinor: number
  providerStatus: string
  state: TBankPaymentState
  providerEventId: string
}

export function parseAndVerifyTBankNotification(
  value: unknown,
  password: string,
): TBankNotification {
  const object = asRecord(value)
  if (!verifyTBankToken(object, password)) throw new Error('Invalid T-Bank notification token')
  const amountMinor = Number(object['Amount'])
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new Error('Invalid T-Bank notification amount')
  const paymentId = requiredString(object, 'PaymentId')
  const orderId = requiredString(object, 'OrderId')
  const providerStatus = requiredString(object, 'Status')
  return {
    paymentId,
    orderId,
    amountMinor,
    providerStatus,
    state: normalizeTBankStatus(providerStatus),
    providerEventId: `${paymentId}:${providerStatus}`,
  }
}

export class TBankClient {
  private readonly baseUrl: string

  constructor(
    private readonly config: TBankConfig,
    private readonly transport: TBankTransport = createTBankTlsTransport(),
  ) {
    if (!config.terminalKey.trim() || !config.password)
      throw new Error('T-Bank terminal key and password are required')
    const base = new URL(config.apiBaseUrl ?? 'https://securepay.tinkoff.ru/')
    if (base.protocol !== 'https:') throw new Error('T-Bank API base URL must use HTTPS')
    this.baseUrl = base.href.endsWith('/') ? base.href : `${base.href}/`
    if (config.notificationUrl) assertHttps(config.notificationUrl, 'T-Bank NotificationURL')
    if (config.successUrl) assertHttps(config.successUrl, 'T-Bank SuccessURL')
    if (config.failUrl) assertHttps(config.failUrl, 'T-Bank FailURL')
  }

  /** T-Bank test terminals carry the DEMO suffix; payments on them never move money. */
  get testMode(): boolean {
    return this.config.terminalKey.trim().endsWith('DEMO')
  }

  /** Present only when the merchant's fiscal settings are configured; then every Init sends one. */
  get sendsReceipts(): boolean {
    return !!this.config.receipt
  }

  private receipt(amountMinor: number, input: TBankReceiptInput): Record<string, unknown> {
    const config = this.config.receipt
    if (!config) throw new Error('T-Bank receipt settings are not configured')
    const email = input.email.trim()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 64)
      throw new Error('T-Bank receipt requires a valid customer email')
    const name = input.itemName.trim().slice(0, 128)
    if (!name) throw new Error('T-Bank receipt item name is required')
    return {
      Email: email,
      Taxation: config.taxation,
      Items: [
        {
          Name: name,
          Price: amountMinor,
          Quantity: 1,
          Amount: amountMinor,
          Tax: config.vat,
          PaymentMethod: 'full_prepayment',
          PaymentObject: 'service',
        },
      ],
    }
  }

  async initPayment(input: {
    amountMinor: number
    orderId: string
    description: string
    receipt?: TBankReceiptInput
  }): Promise<TBankPayment> {
    if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)
      throw new Error('T-Bank payment amount must be a positive safe integer')
    if (!input.orderId || input.orderId.length > 36) throw new Error('Invalid T-Bank order id')
    if (!input.description || input.description.length > 250)
      throw new Error('T-Bank description must be 1-250 characters')

    const payload: Record<string, unknown> = {
      TerminalKey: this.config.terminalKey,
      Amount: input.amountMinor,
      OrderId: input.orderId,
      Description: input.description,
      DATA: { OperationInitiatorType: '0' },
      ...(this.config.notificationUrl ? { NotificationURL: this.config.notificationUrl } : {}),
      ...(this.config.successUrl ? { SuccessURL: this.config.successUrl } : {}),
      ...(this.config.failUrl ? { FailURL: this.config.failUrl } : {}),
    }
    if (this.config.receipt) {
      if (!input.receipt) throw new Error('T-Bank receipt is required for this terminal')
      payload['Receipt'] = this.receipt(input.amountMinor, input.receipt)
    }
    payload['Token'] = tbankToken(payload, this.config.password)
    return this.requestPayment('v2/Init', payload)
  }

  async getPayment(paymentId: string): Promise<TBankPayment> {
    if (!/^\d{1,20}$/.test(paymentId)) throw new Error('Invalid T-Bank payment id')
    const payload: Record<string, unknown> = {
      TerminalKey: this.config.terminalKey,
      PaymentId: paymentId,
    }
    payload['Token'] = tbankToken(payload, this.config.password)
    return this.requestPayment('v2/GetState', payload, { allowZeroAmount: true })
  }

  /**
   * Cancels a payment the customer never paid (NEW or FORM_SHOWED). Nothing was charged, so no
   * refund receipt is sent. Callers check the state first: on a paid payment Cancel is a refund.
   */
  async cancelUnpaidPayment(
    paymentId: string,
  ): Promise<{ providerStatus: string; state: TBankPaymentState }> {
    if (!/^\d{1,20}$/.test(paymentId)) throw new Error('Invalid T-Bank payment id')
    const payload: Record<string, unknown> = {
      TerminalKey: this.config.terminalKey,
      PaymentId: paymentId,
    }
    payload['Token'] = tbankToken(payload, this.config.password)
    const response = await this.transport(new URL('v2/Cancel', this.baseUrl).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const object = cancelResponse(response.status, await response.json().catch(() => null))
    if (!response.ok || object['Success'] !== true || String(object['ErrorCode'] ?? '') !== '0')
      throw new TBankApiError(
        response.status,
        String(object['ErrorCode'] ?? 'provider_error'),
        typeof object['Message'] === 'string' ? object['Message'] : 'T-Bank cancel failed',
      )
    const providerStatus = requiredString(object, 'Status')
    return { providerStatus, state: normalizeTBankStatus(providerStatus) }
  }

  /** Full or partial cancel/refund. The refund receipt mirrors the refunded amount. */
  async cancelPayment(input: {
    paymentId: string
    amountMinor?: number
    receipt?: TBankReceiptInput
  }): Promise<TBankCancellation> {
    if (!/^\d{1,20}$/.test(input.paymentId)) throw new Error('Invalid T-Bank payment id')
    if (
      input.amountMinor !== undefined &&
      (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)
    )
      throw new Error('T-Bank refund amount must be a positive safe integer')
    const payload: Record<string, unknown> = {
      TerminalKey: this.config.terminalKey,
      PaymentId: input.paymentId,
      ...(input.amountMinor !== undefined ? { Amount: input.amountMinor } : {}),
    }
    if (this.config.receipt) {
      if (!input.receipt || input.amountMinor === undefined)
        throw new Error('T-Bank refund receipt requires the refunded amount and customer email')
      payload['Receipt'] = this.receipt(input.amountMinor, input.receipt)
    }
    payload['Token'] = tbankToken(payload, this.config.password)
    const response = await this.transport(new URL('v2/Cancel', this.baseUrl).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const object = cancelResponse(response.status, await response.json().catch(() => null))
    if (!response.ok || object['Success'] !== true || String(object['ErrorCode'] ?? '') !== '0')
      throw new TBankApiError(
        response.status,
        String(object['ErrorCode'] ?? 'provider_error'),
        typeof object['Message'] === 'string' ? object['Message'] : 'T-Bank cancel failed',
      )
    const originalAmountMinor = Number(object['OriginalAmount'])
    const newAmountMinor = Number(object['NewAmount'])
    if (!Number.isSafeInteger(originalAmountMinor) || !Number.isSafeInteger(newAmountMinor))
      throw new Error('T-Bank cancel response has invalid amounts')
    const providerStatus = requiredString(object, 'Status')
    return {
      paymentId: requiredString(object, 'PaymentId'),
      orderId: requiredString(object, 'OrderId'),
      providerStatus,
      state: normalizeTBankStatus(providerStatus),
      originalAmountMinor,
      newAmountMinor,
    }
  }

  verifyNotification(value: unknown): TBankNotification {
    return parseAndVerifyTBankNotification(value, this.config.password)
  }

  private async requestPayment(
    path: string,
    payload: Record<string, unknown>,
    options: { allowZeroAmount?: boolean } = {},
  ): Promise<TBankPayment> {
    const response = await this.transport(new URL(path, this.baseUrl).href, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const object = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      throw new TBankApiError(
        response.status,
        String(object['ErrorCode'] ?? 'provider_error'),
        typeof object['Message'] === 'string' ? object['Message'] : 'T-Bank request failed',
      )
    }
    return parsePayment(body, options)
  }
}
