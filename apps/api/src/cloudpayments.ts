import { createHmac, timingSafeEqual } from 'node:crypto'

export type CloudPaymentsState = 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled'

export type CloudPaymentsConfig = {
  publicId: string
  apiSecret: string
  successUrl?: string
  failUrl?: string
  apiBaseUrl?: string
}

export type CloudPaymentsTransport = (url: string, init: RequestInit) => Promise<Response>

export type CloudPaymentsOrder = {
  orderId: string
  invoiceId: string
  accountId: string
  amountMinor: number
  currency: 'USD'
  confirmationUrl: string
}

export type CloudPaymentsTransaction = {
  transactionId: string
  invoiceId: string
  accountId: string
  providerStatus: string
  state: CloudPaymentsState
  amountMinor: number
  currency: 'USD'
  paid: boolean
  paidAt: string | null
}

export type CloudPaymentsNotification = {
  transactionId: string
  invoiceId: string
  accountId: string
  amountMinor: number
  currency: 'USD'
  providerStatus: string
  state: CloudPaymentsState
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

const asRecord = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('CloudPayments response must be an object')
  return value as Record<string, unknown>
}

const requiredString = (value: Record<string, unknown>, key: string): string => {
  const field = value[key]
  if ((typeof field !== 'string' && typeof field !== 'number') || String(field).length === 0)
    throw new Error(`CloudPayments response is missing ${key}`)
  return String(field)
}

function assertHttps(value: string, label: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error(`${label} must be absolute HTTPS without credentials`)
  return url.href
}

function toMajor(amountMinor: number): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new Error('CloudPayments amount must be a positive safe integer in minor units')
  return Number((amountMinor / 100).toFixed(2))
}

function toMinor(value: unknown): number {
  const amount = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Invalid CloudPayments amount')
  const minor = Math.round(amount * 100)
  if (!Number.isSafeInteger(minor) || Math.abs(minor / 100 - amount) > 1e-9)
    throw new Error('CloudPayments amount has unsupported precision')
  return minor
}

export function normalizeCloudPaymentsStatus(status: string): CloudPaymentsState {
  if (status === 'Completed') return 'succeeded'
  if (status === 'Authorized') return 'waiting_for_capture'
  if (status === 'Cancelled' || status === 'Declined') return 'canceled'
  return 'pending'
}

export function cloudPaymentsHmac(rawBody: string, apiSecret: string): string {
  if (!apiSecret) throw new Error('CloudPayments API secret is required')
  return createHmac('sha256', apiSecret).update(rawBody, 'utf8').digest('base64')
}

export function verifyCloudPaymentsHmac(
  rawBody: string,
  suppliedSignature: string | null | undefined,
  apiSecret: string,
): boolean {
  if (!suppliedSignature) return false
  const expected = cloudPaymentsHmac(rawBody, apiSecret)
  const left = Buffer.from(suppliedSignature, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

export function parseAndVerifyCloudPaymentsNotification(input: {
  rawBody: string
  signature: string | null | undefined
  apiSecret: string
}): CloudPaymentsNotification {
  if (!verifyCloudPaymentsHmac(input.rawBody, input.signature, input.apiSecret))
    throw new Error('Invalid CloudPayments notification signature')
  const form = new URLSearchParams(input.rawBody)
  const transactionId = form.get('TransactionId')
  const invoiceId = form.get('InvoiceId')
  const accountId = form.get('AccountId')
  const status = form.get('Status')
  const currency = form.get('Currency')
  if (!transactionId || !invoiceId || !accountId || !status)
    throw new Error('CloudPayments notification is missing payment identity')
  if (currency !== 'USD') throw new Error('Revenue Control CloudPayments notification must be USD')
  const amountMinor = toMinor(form.get('Amount'))
  return {
    transactionId,
    invoiceId,
    accountId,
    amountMinor,
    currency: 'USD',
    providerStatus: status,
    state: normalizeCloudPaymentsStatus(status),
    providerEventId: `${transactionId}:${status}`,
  }
}

function parseOrder(
  value: unknown,
  expected: { invoiceId: string; accountId: string },
): CloudPaymentsOrder {
  const root = asRecord(value)
  if (root['Success'] !== true) {
    throw new Error(
      typeof root['Message'] === 'string' ? root['Message'] : 'CloudPayments order creation failed',
    )
  }
  const model = asRecord(root['Model'])
  const currency = requiredString(model, 'Currency')
  if (currency !== 'USD') throw new Error('CloudPayments order currency must be USD')
  // orders/create does not echo InvoiceId/AccountId in its documented response. Those identities
  // therefore remain the exact server-owned values sent in this request, and are revalidated later
  // against /v2/payments/find before any subscription state is changed.
  return {
    orderId: requiredString(model, 'Id'),
    invoiceId: expected.invoiceId,
    accountId: expected.accountId,
    amountMinor: toMinor(model['Amount']),
    currency: 'USD',
    confirmationUrl: assertHttps(requiredString(model, 'Url'), 'CloudPayments payment URL'),
  }
}

function parseTransaction(value: unknown, expectedInvoiceId: string): CloudPaymentsTransaction {
  const root = asRecord(value)
  const rawModel = root['Model']
  if (rawModel === null || rawModel === undefined) {
    throw new Error(
      typeof root['Message'] === 'string' ? root['Message'] : 'CloudPayments payment not found',
    )
  }
  const model = asRecord(rawModel)
  const invoiceId = requiredString(model, 'InvoiceId')
  if (invoiceId !== expectedInvoiceId)
    throw new Error('CloudPayments transaction invoice does not match server checkout')
  const currency = requiredString(model, 'Currency')
  if (currency !== 'USD') throw new Error('Revenue Control CloudPayments transaction must be USD')
  const providerStatus = requiredString(model, 'Status')
  const state = normalizeCloudPaymentsStatus(providerStatus)
  const paidAtRaw = model['ConfirmDateIso'] ?? model['AuthDateIso'] ?? null
  const paidAt =
    typeof paidAtRaw === 'string' && paidAtRaw.length > 0 ? new Date(paidAtRaw).toISOString() : null
  return {
    transactionId: requiredString(model, 'TransactionId'),
    invoiceId,
    accountId: requiredString(model, 'AccountId'),
    providerStatus,
    state,
    amountMinor: toMinor(model['Amount']),
    currency: 'USD',
    paid: state === 'succeeded',
    paidAt: state === 'succeeded' ? paidAt : null,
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
      throw new Error('CloudPayments PublicId and API Secret are required')
    const base = new URL(config.apiBaseUrl ?? 'https://api.cloudpayments.ru/')
    if (base.protocol !== 'https:') throw new Error('CloudPayments API base URL must use HTTPS')
    this.baseUrl = base.href.endsWith('/') ? base.href : `${base.href}/`
    this.authorization = `Basic ${Buffer.from(`${config.publicId}:${config.apiSecret}`, 'utf8').toString('base64')}`
    if (config.successUrl) assertHttps(config.successUrl, 'CloudPayments SuccessRedirectUrl')
    if (config.failUrl) assertHttps(config.failUrl, 'CloudPayments FailRedirectUrl')
  }

  async createOrder(input: {
    amountMinor: number
    invoiceId: string
    accountId: string
    description: string
    idempotencyKey: string
  }): Promise<CloudPaymentsOrder> {
    if (!input.invoiceId || input.invoiceId.length > 50)
      throw new Error('Invalid CloudPayments InvoiceId')
    if (!input.accountId || input.accountId.length > 255)
      throw new Error('Invalid CloudPayments AccountId')
    if (!input.description || input.description.length > 255)
      throw new Error('CloudPayments description must be 1-255 characters')
    if (!input.idempotencyKey || input.idempotencyKey.length > 128)
      throw new Error('CloudPayments idempotency key is required')

    const body = {
      Amount: toMajor(input.amountMinor),
      Currency: 'USD',
      Description: input.description,
      InvoiceId: input.invoiceId,
      AccountId: input.accountId,
      SendEmail: false,
      RequireConfirmation: false,
      ...(this.config.successUrl ? { SuccessRedirectUrl: this.config.successUrl } : {}),
      ...(this.config.failUrl ? { FailRedirectUrl: this.config.failUrl } : {}),
    }
    const result = await this.request('orders/create', body, input.idempotencyKey)
    const order = parseOrder(result, { invoiceId: input.invoiceId, accountId: input.accountId })
    if (order.amountMinor !== input.amountMinor)
      throw new Error('CloudPayments order amount does not match server checkout')
    return order
  }

  async findPayment(invoiceId: string): Promise<CloudPaymentsTransaction> {
    if (!invoiceId || invoiceId.length > 50) throw new Error('Invalid CloudPayments InvoiceId')
    const result = await this.request('v2/payments/find', { InvoiceId: invoiceId })
    return parseTransaction(result, invoiceId)
  }

  verifyNotification(
    rawBody: string,
    signature: string | null | undefined,
  ): CloudPaymentsNotification {
    return parseAndVerifyCloudPaymentsNotification({
      rawBody,
      signature,
      apiSecret: this.config.apiSecret,
    })
  }

  private async request(
    path: string,
    body: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const response = await this.transport(new URL(path, this.baseUrl).href, {
      method: 'POST',
      headers: {
        authorization: this.authorization,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'x-request-id': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    })
    const payload: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const object =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
      throw new CloudPaymentsApiError(
        response.status,
        typeof object['Message'] === 'string' ? object['Message'] : 'CloudPayments request failed',
      )
    }
    return payload
  }
}
