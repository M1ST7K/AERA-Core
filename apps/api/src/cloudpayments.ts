import { createHmac, timingSafeEqual } from 'node:crypto'

export type CloudPaymentsCurrency = 'RUB' | 'USD'
export type CloudPaymentsState = 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled'

export type CloudPaymentsConfig = {
  publicId: string
  apiSecret: string
  successRedirectUrl?: string
  failRedirectUrl?: string
  apiBaseUrl?: string
}

export type CloudPaymentsTransport = (url: string, init: RequestInit) => Promise<Response>

export type CloudPaymentsHostedOrder = {
  id: string
  invoiceId: string
  amountMinor: number
  currency: CloudPaymentsCurrency
  confirmationUrl: string
}

export type CloudPaymentsPayment = {
  transactionId: string
  invoiceId: string
  amountMinor: number
  currency: CloudPaymentsCurrency
  providerStatus: string
  state: CloudPaymentsState
  paid: boolean
  paidAt: string | null
  accountId: string | null
}

export type CloudPaymentsNotification = {
  transactionId: string
  invoiceId: string
  amountMinor: number
  currency: CloudPaymentsCurrency
  providerStatus: string
  state: CloudPaymentsState
  accountId: string | null
  providerEventId: string
}

export class CloudPaymentsApiError extends Error {
  constructor(
    readonly httpStatus: number,
    message: string,
  ) {
    super(message)
    this.name = 'CloudPaymentsApiError'
  }
}

function assertHttps(value: string, label: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error(`${label} must be absolute HTTPS without credentials`)
  return url.href
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('CloudPayments response must be an object')
  return value as Record<string, unknown>
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const field = value[key]
  if ((typeof field !== 'string' && typeof field !== 'number') || String(field).length === 0)
    throw new Error(`CloudPayments response is missing ${key}`)
  return String(field)
}

function currency(value: unknown): CloudPaymentsCurrency {
  if (value !== 'RUB' && value !== 'USD') throw new Error('Unsupported CloudPayments currency')
  return value
}

function majorToMinor(value: unknown): number {
  if (typeof value !== 'number' && typeof value !== 'string')
    throw new Error('CloudPayments amount is invalid')
  const text = String(value).trim()
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('CloudPayments amount is invalid')
  const [whole, fraction = ''] = text.split('.')
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  if (!Number.isSafeInteger(minor) || minor <= 0)
    throw new Error('CloudPayments amount is out of range')
  return minor
}

function minorToMajor(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new Error('CloudPayments amount must be a positive integer minor-unit amount')
  return Number((value / 100).toFixed(2))
}

export function normalizeCloudPaymentsStatus(status: string): CloudPaymentsState {
  if (status === 'Completed') return 'succeeded'
  if (status === 'Authorized') return 'waiting_for_capture'
  if (['Declined', 'Cancelled', 'Canceled', 'Voided'].includes(status)) return 'canceled'
  return 'pending'
}

export function cloudPaymentsHmac(rawBody: string, apiSecret: string): string {
  if (!apiSecret) throw new Error('CloudPayments API secret is required')
  return createHmac('sha256', apiSecret).update(rawBody, 'utf8').digest('base64')
}

export function verifyCloudPaymentsHmac(
  rawBody: string,
  suppliedBase64: string | null | undefined,
  apiSecret: string,
): boolean {
  if (!suppliedBase64) return false
  const expected = Buffer.from(cloudPaymentsHmac(rawBody, apiSecret), 'utf8')
  const supplied = Buffer.from(suppliedBase64.trim(), 'utf8')
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

/** Parses a POST notification only after the caller has verified Content-HMAC for this raw body. */
export function parseCloudPaymentsNotification(rawBody: string): CloudPaymentsNotification {
  const values = new URLSearchParams(rawBody)
  const transactionId = values.get('TransactionId')
  const invoiceId = values.get('InvoiceId')
  const status = values.get('Status')
  if (!transactionId || !/^\d+$/.test(transactionId))
    throw new Error('CloudPayments notification is missing TransactionId')
  if (!invoiceId) throw new Error('CloudPayments notification is missing InvoiceId')
  if (!status) throw new Error('CloudPayments notification is missing Status')
  const notificationCurrency = currency(values.get('Currency'))
  const amountMinor = majorToMinor(values.get('Amount'))
  return {
    transactionId,
    invoiceId,
    amountMinor,
    currency: notificationCurrency,
    providerStatus: status,
    state: normalizeCloudPaymentsStatus(status),
    accountId: values.get('AccountId'),
    providerEventId: `${transactionId}:${status}`,
  }
}

function parsePayment(value: unknown): CloudPaymentsPayment {
  const response = asRecord(value)
  if (response['Success'] !== true) {
    throw new Error(
      typeof response['Message'] === 'string' ? response['Message'] : 'CloudPayments request failed',
    )
  }
  const model = asRecord(response['Model'])
  const status = requiredString(model, 'Status')
  const state = normalizeCloudPaymentsStatus(status)
  return {
    transactionId: requiredString(model, 'TransactionId'),
    invoiceId: requiredString(model, 'InvoiceId'),
    amountMinor: majorToMinor(model['Amount']),
    currency: currency(model['Currency']),
    providerStatus: status,
    state,
    paid: state === 'succeeded',
    paidAt:
      typeof model['ConfirmDateIso'] === 'string' && model['ConfirmDateIso'].length > 0
        ? new Date(`${model['ConfirmDateIso']}Z`).toISOString()
        : null,
    accountId: typeof model['AccountId'] === 'string' ? model['AccountId'] : null,
  }
}

export class CloudPaymentsClient {
  private readonly baseUrl: string
  private readonly authorization: string

  constructor(
    private readonly config: CloudPaymentsConfig,
    private readonly transport: CloudPaymentsTransport = (url, init) => fetch(url, init),
  ) {
    if (!config.publicId.trim() || !config.apiSecret)
      throw new Error('CloudPayments Public ID and API Secret are required')
    const base = new URL(config.apiBaseUrl ?? 'https://api.cloudpayments.ru/')
    if (base.protocol !== 'https:' || base.username || base.password)
      throw new Error('CloudPayments API base URL must use HTTPS without credentials')
    this.baseUrl = base.href.endsWith('/') ? base.href : `${base.href}/`
    this.authorization = `Basic ${Buffer.from(`${config.publicId}:${config.apiSecret}`, 'utf8').toString('base64')}`
    if (config.successRedirectUrl)
      assertHttps(config.successRedirectUrl, 'CloudPayments SuccessRedirectUrl')
    if (config.failRedirectUrl) assertHttps(config.failRedirectUrl, 'CloudPayments FailRedirectUrl')
  }

  async createHostedOrder(input: {
    amountMinor: number
    currency: CloudPaymentsCurrency
    invoiceId: string
    description: string
    idempotencyKey: string
    accountId?: string
  }): Promise<CloudPaymentsHostedOrder> {
    if (!input.invoiceId || input.invoiceId.length > 128)
      throw new Error('Invalid CloudPayments invoice id')
    if (!input.idempotencyKey || input.idempotencyKey.length > 128)
      throw new Error('Invalid CloudPayments idempotency key')
    if (!input.description || input.description.length > 140)
      throw new Error('CloudPayments description must be 1-140 characters')
    const body = {
      Amount: minorToMajor(input.amountMinor),
      Currency: input.currency,
      Description: input.description,
      RequireConfirmation: false,
      SendEmail: false,
      InvoiceId: input.invoiceId,
      ...(input.accountId ? { AccountId: input.accountId } : {}),
      ...(this.config.successRedirectUrl
        ? { SuccessRedirectUrl: this.config.successRedirectUrl }
        : {}),
      ...(this.config.failRedirectUrl ? { FailRedirectUrl: this.config.failRedirectUrl } : {}),
    }
    const response = await this.request('orders/create', body, input.idempotencyKey)
    const model = asRecord(response['Model'])
    const orderCurrency = currency(model['Currency'])
    const amountMinor = majorToMinor(model['Amount'])
    const confirmationUrl = assertHttps(requiredString(model, 'Url'), 'CloudPayments order URL')
    if (orderCurrency !== input.currency || amountMinor !== input.amountMinor)
      throw new Error('CloudPayments order amount/currency does not match canonical checkout')
    return {
      id: requiredString(model, 'Id'),
      invoiceId: input.invoiceId,
      amountMinor,
      currency: orderCurrency,
      confirmationUrl,
    }
  }

  async findPaymentByInvoiceId(invoiceId: string): Promise<CloudPaymentsPayment> {
    if (!invoiceId || invoiceId.length > 128) throw new Error('Invalid CloudPayments invoice id')
    return parsePayment(await this.request('v2/payments/find', { InvoiceId: invoiceId }))
  }

  verifyNotification(rawBody: string, contentHmac: string | null | undefined): CloudPaymentsNotification {
    if (!verifyCloudPaymentsHmac(rawBody, contentHmac, this.config.apiSecret))
      throw new Error('Invalid CloudPayments notification HMAC')
    return parseCloudPaymentsNotification(rawBody)
  }

  private async request(
    path: string,
    body: Readonly<Record<string, unknown>>,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    const response = await this.transport(new URL(path, this.baseUrl).href, {
      method: 'POST',
      headers: {
        authorization: this.authorization,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'x-request-id': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    })
    const value: unknown = await response.json().catch(() => null)
    if (!response.ok)
      throw new CloudPaymentsApiError(
        response.status,
        value && typeof value === 'object' && typeof (value as Record<string, unknown>)['Message'] === 'string'
          ? String((value as Record<string, unknown>)['Message'])
          : 'CloudPayments request failed',
      )
    const result = asRecord(value)
    if (result['Success'] !== true)
      throw new CloudPaymentsApiError(
        response.status,
        typeof result['Message'] === 'string' ? result['Message'] : 'CloudPayments request failed',
      )
    return result
  }
}
