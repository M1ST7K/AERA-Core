import { ConnectorError } from '@aera/connector-sdk'
import type { GenericEvent } from './index'

/** Official Tilda Forms → Webhook transport. Auth is checked before calling this parser. */
const MAX_BYTES = 65_536
const reject = (): never => {
  throw new ConnectorError('VALIDATION_FAILED', 'Invalid Tilda webhook payload')
}

const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const id = (value: unknown): string | null =>
  typeof value === 'string' && /^[A-Za-z0-9:._-]{1,180}$/.test(value)
    ? value
    : null

function decode(body: string, contentType: string | undefined): Record<string, unknown> {
  if (Buffer.byteLength(body, 'utf8') > MAX_BYTES) return reject()
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase()
  if (mediaType === 'application/json') {
    try {
      return object(JSON.parse(body)) ?? reject()
    } catch {
      return reject()
    }
  }
  if (mediaType !== 'application/x-www-form-urlencoded') return reject()
  const result: Record<string, unknown> = Object.create(null)
  let count = 0
  for (const [key, value] of new URLSearchParams(body)) {
    if (++count > 128 || key.length > 100 || Object.hasOwn(result, key)) return reject()
    result[key] = value
  }
  return result
}

/**
 * Tilda sends form fields containing personal contact details. Only the stable source
 * identity and explicitly approved business attributes become canonical events.
 * Never persist Name, Email, Phone, Comments, COOKIES or arbitrary form fields.
 */
export function parseTildaEvents(
  body: string,
  contentType: string | undefined,
  receivedAt: string,
): GenericEvent[] {
  if (Number.isNaN(Date.parse(receivedAt))) return reject()
  const payload = decode(body, contentType)
  if (Object.keys(payload).length === 1 && payload['test'] === 'test') return []
  const transactionId = id(payload['tranid'])
  const payment = object(payload['payment'])
  const orderId = id(
    payment?.['orderid'] ?? payload['payment[orderid]'] ?? payload['payment.orderid'],
  )
  if (!transactionId && !orderId) return reject()
  const rawLeadId = id(payload['aera_lead_id'])
  const aeraLeadId =
    rawLeadId && /^al_[a-zA-Z0-9_-]{2,128}$/.test(rawLeadId) ? rawLeadId : undefined
  const fields: Record<string, unknown> = {
    status: 'new',
    ...(aeraLeadId ? { aera_lead_id: aeraLeadId } : {}),
  }
  if (orderId) {
    const amount = payment?.['amount'] ?? payload['payment[amount]'] ?? payload['payment.amount']
    const currency =
      payment?.['currency'] ?? payload['payment[currency]'] ?? payload['payment.currency']
    // A form submission is not a confirmed payment. Do not infer money or a default currency.
    if (
      (typeof amount === 'number' || typeof amount === 'string') &&
      typeof currency === 'string' &&
      /^[A-Z]{3}$/.test(currency) &&
      /^(?:0|[1-9][0-9]{0,11})(?:[.][0-9]{1,4})?$/.test(String(amount))
    ) {
      fields['amount'] = amount
      fields['currency'] = currency
    }
    return [
      {
        event_id: 'tilda:order:' + orderId,
        occurred_at: receivedAt,
        entity_type: 'order',
        operation: 'created',
        external_id: orderId,
        fields,
      },
    ]
  }
  return [
    {
      event_id: 'tilda:lead:' + transactionId,
      occurred_at: receivedAt,
      entity_type: 'lead',
      operation: 'created',
      external_id: transactionId!,
      fields,
    },
  ]
}
