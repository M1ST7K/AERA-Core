import { Buffer } from 'node:buffer'

export const YOOKASSA_PAYMENT_STATUSES = [
  'pending',
  'waiting_for_capture',
  'succeeded',
  'canceled',
] as const
export type YooKassaPaymentStatus = (typeof YOOKASSA_PAYMENT_STATUSES)[number]

export const YOOKASSA_PAYMENT_EVENTS = [
  'payment.waiting_for_capture',
  'payment.succeeded',
  'payment.canceled',
] as const
export type YooKassaPaymentEvent = (typeof YOOKASSA_PAYMENT_EVENTS)[number]

export type YooKassaPayment = {
  id: string
  status: YooKassaPaymentStatus
  paid: boolean
  amountMinor: number
  currency: 'RUB'
  createdAt: string
  capturedAt: string | null
  confirmationUrl: string | null
  metadata: Readonly<Record<string, unknown>>
  cancellationReason: string | null
}

export type YooKassaNotification = {
  event: YooKassaPaymentEvent
  paymentId: string
  providerEventId: string
}

export type YooKassaConfig = {
  shopId: string
  secretKey: string
  returnUrl: string
  apiBaseUrl?: string
}

export type CreateYooKassaPayment = {
  amountMinor: number
  idempotencyKey: string
  description: string
  metadata: Readonly<Record<string, string>>
}

export type YooKassaTransport = (url: string, init: RequestInit) => Promise<Response>

export class YooKassaApiError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'YooKassaApiError'
  }
}

const asRecord = (value: unknown): Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('YooKassa response must be an object')
  return value as Record<string, unknown>
}

const requiredString = (object: Record<string, unknown>, key: string): string => {
  const value = object[key]
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`YooKassa response is missing ${key}`)
  return value
}

function minorFromValue(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+\.\d{2}$/.test(value))
    throw new Error('YooKassa amount.value must contain exactly two decimal places')
  const [whole, fraction] = value.split('.') as [string, string]
  const minor = Number(whole) * 100 + Number(fraction)
  if (!Number.isSafeInteger(minor) || minor <= 0)
    throw new Error('YooKassa amount is outside the supported range')
  return minor
}

function valueFromMinor(amountMinor: number): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new Error('Payment amount must be a positive safe integer')
  return `${Math.floor(amountMinor / 100)}.${String(amountMinor % 100).padStart(2, '0')}`
}

function parsePayment(value: unknown): YooKassaPayment {
  const object = asRecord(value)
  const status = requiredString(object, 'status')
  if (!YOOKASSA_PAYMENT_STATUSES.includes(status as YooKassaPaymentStatus))
    throw new Error(`Unsupported YooKassa payment status ${status}`)

  const amount = asRecord(object['amount'])
  if (amount['currency'] !== 'RUB') throw new Error('YooKassa payment currency must be RUB')

  const confirmation = object['confirmation']
  const confirmationUrl =
    confirmation === null || confirmation === undefined
      ? null
      : typeof asRecord(confirmation)['confirmation_url'] === 'string'
        ? (asRecord(confirmation)['confirmation_url'] as string)
        : null
  const metadata = object['metadata']
  const cancellation = object['cancellation_details']

  return {
    id: requiredString(object, 'id'),
    status: status as YooKassaPaymentStatus,
    paid: object['paid'] === true,
    amountMinor: minorFromValue(amount['value']),
    currency: 'RUB',
    createdAt: requiredString(object, 'created_at'),
    capturedAt: typeof object['captured_at'] === 'string' ? object['captured_at'] : null,
    confirmationUrl,
    metadata:
      metadata === null || metadata === undefined ? {} : Object.freeze({ ...asRecord(metadata) }),
    cancellationReason:
      cancellation === null || cancellation === undefined
        ? null
        : typeof asRecord(cancellation)['reason'] === 'string'
          ? (asRecord(cancellation)['reason'] as string)
          : null,
  }
}

export function parseYooKassaNotification(value: unknown): YooKassaNotification {
  const root = asRecord(value)
  if (root['type'] !== 'notification') throw new Error('Unsupported YooKassa webhook type')
  const event = requiredString(root, 'event')
  if (!YOOKASSA_PAYMENT_EVENTS.includes(event as YooKassaPaymentEvent))
    throw new Error(`Unsupported YooKassa webhook event ${event}`)
  const payment = asRecord(root['object'])
  const paymentId = requiredString(payment, 'id')
  return {
    event: event as YooKassaPaymentEvent,
    paymentId,
    // YooKassa Basic Auth notifications do not carry a standalone event id. The payment/status
    // transition is the durable provider event identity for replay/duplicate handling.
    providerEventId: `${event}:${paymentId}`,
  }
}

export class YooKassaClient {
  private readonly baseUrl: string
  private readonly authorization: string

  constructor(
    private readonly config: YooKassaConfig,
    private readonly transport: YooKassaTransport = (url, init) => fetch(url, init),
  ) {
    if (!config.shopId.trim() || !config.secretKey)
      throw new Error('YooKassa shop id and secret key are required')
    const returnUrl = new URL(config.returnUrl)
    if (returnUrl.protocol !== 'https:') throw new Error('YooKassa return URL must use HTTPS')
    const base = new URL(config.apiBaseUrl ?? 'https://api.yookassa.ru/v3/')
    if (base.protocol !== 'https:') throw new Error('YooKassa API base URL must use HTTPS')
    this.baseUrl = base.href.endsWith('/') ? base.href : `${base.href}/`
    this.authorization = `Basic ${Buffer.from(`${config.shopId}:${config.secretKey}`).toString('base64')}`
  }

  async createPayment(input: CreateYooKassaPayment): Promise<YooKassaPayment> {
    if (!input.idempotencyKey || input.idempotencyKey.length > 64)
      throw new Error('YooKassa idempotency key must be 1-64 characters')
    if (!input.description || input.description.length > 128)
      throw new Error('YooKassa payment description must be 1-128 characters')

    return this.requestPayment('payments', {
      method: 'POST',
      headers: {
        authorization: this.authorization,
        'content-type': 'application/json',
        'idempotence-key': input.idempotencyKey,
      },
      body: JSON.stringify({
        amount: { value: valueFromMinor(input.amountMinor), currency: 'RUB' },
        capture: true,
        confirmation: { type: 'redirect', return_url: this.config.returnUrl },
        description: input.description,
        metadata: input.metadata,
      }),
    })
  }

  async getPayment(paymentId: string): Promise<YooKassaPayment> {
    if (!paymentId || paymentId.includes('/')) throw new Error('Invalid YooKassa payment id')
    return this.requestPayment(`payments/${encodeURIComponent(paymentId)}`, {
      method: 'GET',
      headers: { authorization: this.authorization },
    })
  }

  private async requestPayment(path: string, init: RequestInit): Promise<YooKassaPayment> {
    const response = await this.transport(new URL(path, this.baseUrl).href, init)
    const body: unknown = await response.json().catch(() => null)
    if (!response.ok) {
      const error = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      const code = typeof error['code'] === 'string' ? error['code'] : 'provider_error'
      const description =
        typeof error['description'] === 'string' ? error['description'] : 'YooKassa request failed'
      throw new YooKassaApiError(response.status, code, description)
    }
    return parsePayment(body)
  }
}
