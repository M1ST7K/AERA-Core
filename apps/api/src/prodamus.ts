import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Prodamus payment form (payform.ru) for customers paying with cards issued outside Russia.
 *
 * - Checkout: the server asks the merchant form for a one-off payment link (`do=link`) with the
 *   canonical server amount; the customer pays on the Prodamus page. No recurring token is created.
 * - Notification: Prodamus POSTs the order as a PHP-style form body and signs it in the `Sign`
 *   header: HMAC-SHA256 (merchant secret key) over the body as JSON with keys sorted recursively and
 *   every value as a string, the way the official PHP `Hmac::create` builds it.
 *
 * Prodamus has no server API to re-read an order, so the signed notification is the authority. The
 * amount, currency and our checkout id in it must still match the local payment exactly.
 */

export type ProdamusState = 'pending' | 'waiting_for_capture' | 'succeeded' | 'canceled'

export type ProdamusCurrency = 'RUB' | 'USD'

export type ProdamusConfig = {
  /** Merchant payment form, e.g. https://aera.payform.ru/ */
  formUrl: string
  secretKey: string
  notificationUrl: string
  successUrl?: string
  returnUrl?: string
}

export type ProdamusTransport = (url: string, init: RequestInit) => Promise<Response>

export type ProdamusPaymentLink = {
  checkoutId: string
  amountMinor: number
  currency: ProdamusCurrency
  confirmationUrl: string
}

export type ProdamusNotification = {
  /** Our checkout attempt id, sent as `order_id` and returned by Prodamus as `order_num`. */
  checkoutId: string
  /** Prodamus's own order id. */
  prodamusOrderId: string
  amountMinor: number
  currency: ProdamusCurrency | null
  providerStatus: string
  state: ProdamusState
  paid: boolean
  paidAt: string | null
  providerEventId: string
}

export class ProdamusApiError extends Error {
  constructor(
    readonly httpStatus: number,
    message: string,
  ) {
    super(message)
    this.name = 'ProdamusApiError'
  }
}

type Signable = string | Signable[] | { [key: string]: Signable }

function assertHttps(value: string, label: string): string {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password)
    throw new Error(`${label} must be absolute HTTPS without credentials`)
  return url.href
}

function toMajor(amountMinor: number): string {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new Error('Prodamus amount must be a positive safe integer in minor units')
  return (amountMinor / 100).toFixed(2)
}

function toMinor(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!/^\d+(\.\d{1,2})?$/.test(text)) throw new Error('Invalid Prodamus amount')
  const [whole, fraction = ''] = text.split('.')
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  if (!Number.isSafeInteger(minor) || minor <= 0) throw new Error('Invalid Prodamus amount')
  return minor
}

function currencyOf(value: unknown): ProdamusCurrency | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const code = value.trim().toUpperCase()
  if (code === 'RUB' || code === 'USD') return code
  throw new Error('Unsupported Prodamus currency')
}

/** PHP `ksort` + `strval` on every leaf; sequential arrays stay arrays. */
function normalize(value: unknown): Signable {
  if (Array.isArray(value)) return value.map(normalize)
  if (value !== null && typeof value === 'object') {
    const out: { [key: string]: Signable } = {}
    for (const key of Object.keys(value).sort())
      out[key] = normalize((value as Record<string, unknown>)[key])
    return out
  }
  if (value === null || value === undefined || value === false) return ''
  if (value === true) return '1'
  return String(value)
}

/**
 * Body JSON as PHP `json_encode($data, JSON_UNESCAPED_UNICODE)` writes it. PHP also escapes "/" as
 * "\/"; libraries in other languages sign without that escape, so verification accepts both.
 */
function signedJson(data: unknown, escapeSlashes: boolean): string {
  const json = JSON.stringify(normalize(data))
  return escapeSlashes ? json.replace(/\//g, '\\/') : json
}

export function prodamusSignature(data: unknown, secretKey: string, escapeSlashes = true): string {
  return createHmac('sha256', secretKey)
    .update(signedJson(data, escapeSlashes), 'utf8')
    .digest('hex')
}

function safeEqualHex(expected: string, received: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(received, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export function verifyProdamusSignature(
  data: unknown,
  secretKey: string,
  signature: string | null | undefined,
): boolean {
  const received = signature?.trim().toLowerCase() ?? ''
  if (!/^[0-9a-f]{64}$/.test(received)) return false
  return (
    safeEqualHex(prodamusSignature(data, secretKey, true), received) ||
    safeEqualHex(prodamusSignature(data, secretKey, false), received)
  )
}

/**
 * Parses a PHP-style form body (`products[0][name]=…`) into nested objects and arrays, the shape
 * PHP's `$_POST` has when Prodamus computes the signature.
 */
export function parsePhpFormBody(rawBody: string): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  for (const [name, value] of new URLSearchParams(rawBody)) {
    const match = /^([^[\]]+)((?:\[[^[\]]*\])*)$/.exec(name)
    if (!match) throw new Error('Invalid Prodamus form field')
    const path = [match[1]!, ...[...match[2]!.matchAll(/\[([^[\]]*)\]/g)].map((m) => m[1]!)]
    if (path.length > 6 || path.some((part) => part === '' || part === '__proto__'))
      throw new Error('Invalid Prodamus form field')
    let node: Record<string, unknown> = root
    for (const [index, key] of path.entries()) {
      if (index === path.length - 1) {
        node[key] = value
      } else {
        const next = node[key]
        if (next === undefined) node[key] = {}
        else if (typeof next !== 'object' || next === null)
          throw new Error('Invalid Prodamus form field')
        node = node[key] as Record<string, unknown>
      }
    }
  }
  return toArrays(root) as Record<string, unknown>
}

/** Objects whose keys are exactly 0..n-1 become arrays, as PHP json_encode writes them. */
function toArrays(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  const converted = Object.fromEntries(keys.map((key) => [key, toArrays(record[key])]))
  const sequential = keys.length > 0 && keys.every((key, index) => key === String(index))
  return sequential ? keys.map((key) => converted[key]) : converted
}

function stateOf(status: string): ProdamusState {
  if (status === 'success') return 'succeeded'
  if (status === 'order_canceled' || status === 'order_denied') return 'canceled'
  return 'pending'
}

function text(value: unknown, label: string, max = 255): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw new Error(`Invalid Prodamus ${label}`)
  return value.trim()
}

function paidAtOf(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Date.parse(value.trim().replace(' ', 'T'))
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
}

export function parseAndVerifyProdamusNotification(input: {
  rawBody: string
  signature: string | null | undefined
  secretKey: string
}): ProdamusNotification {
  const body = parsePhpFormBody(input.rawBody)
  if (!verifyProdamusSignature(body, input.secretKey, input.signature))
    throw new Error('Invalid Prodamus notification signature')
  const providerStatus = text(body['payment_status'], 'payment_status', 64)
  const state = stateOf(providerStatus)
  const prodamusOrderId = text(body['order_id'], 'order_id', 64)
  const submit =
    body['submit'] && typeof body['submit'] === 'object'
      ? (body['submit'] as Record<string, unknown>)
      : {}
  return {
    checkoutId: text(body['order_num'], 'order_num', 64),
    prodamusOrderId,
    amountMinor: toMinor(body['sum']),
    currency: currencyOf(body['currency'] ?? submit['currency']),
    providerStatus,
    state,
    paid: state === 'succeeded',
    paidAt: state === 'succeeded' ? paidAtOf(body['date']) : null,
    providerEventId: `${prodamusOrderId}:${providerStatus}`,
  }
}

export class ProdamusClient {
  private readonly formUrl: string

  constructor(
    private readonly config: ProdamusConfig,
    private readonly transport: ProdamusTransport = (url, init) => fetch(url, init),
  ) {
    if (!config.secretKey) throw new Error('Prodamus secret key is required')
    this.formUrl = assertHttps(config.formUrl, 'Prodamus form URL')
    assertHttps(config.notificationUrl, 'Prodamus notification URL')
    if (config.successUrl) assertHttps(config.successUrl, 'Prodamus success URL')
    if (config.returnUrl) assertHttps(config.returnUrl, 'Prodamus return URL')
  }

  /** A one-off payment link for exactly this checkout; Prodamus answers with the link as text. */
  async createPaymentLink(input: {
    checkoutId: string
    amountMinor: number
    currency: ProdamusCurrency
    description: string
    customerEmail?: string | undefined
  }): Promise<ProdamusPaymentLink> {
    if (!input.checkoutId || input.checkoutId.length > 64)
      throw new Error('Invalid Prodamus order id')
    if (!input.description || input.description.length > 255)
      throw new Error('Prodamus description must be 1-255 characters')
    const params = new URLSearchParams({
      do: 'link',
      order_id: input.checkoutId,
      currency: input.currency.toLowerCase(),
      'products[0][name]': input.description,
      'products[0][price]': toMajor(input.amountMinor),
      'products[0][quantity]': '1',
      payments_limit: '1',
      installments_disabled: '1',
      urlNotification: this.config.notificationUrl,
      ...(this.config.successUrl ? { urlSuccess: this.config.successUrl } : {}),
      ...(this.config.returnUrl ? { urlReturn: this.config.returnUrl } : {}),
      ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
    })
    const url = new URL(this.formUrl)
    url.search = params.toString()
    const response = await this.transport(url.href, { method: 'GET' })
    const body = (await response.text().catch(() => '')).trim()
    if (!response.ok) throw new ProdamusApiError(response.status, 'Prodamus link request failed')
    let confirmationUrl: string
    try {
      confirmationUrl = assertHttps(body, 'Prodamus payment link')
    } catch {
      throw new ProdamusApiError(response.status, 'Prodamus did not return a payment link')
    }
    return {
      checkoutId: input.checkoutId,
      amountMinor: input.amountMinor,
      currency: input.currency,
      confirmationUrl,
    }
  }

  verifyNotification(rawBody: string, signature: string | null | undefined): ProdamusNotification {
    return parseAndVerifyProdamusNotification({
      rawBody,
      signature,
      secretKey: this.config.secretKey,
    })
  }
}
