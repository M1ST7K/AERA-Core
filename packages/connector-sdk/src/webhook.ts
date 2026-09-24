import { createHmac, timingSafeEqual } from 'node:crypto'
import { ConnectorError } from './errors'

export type WebhookRequest = {
  headers: Record<string, string | undefined>
  /** Raw body exactly as received; signatures are computed over bytes, not parsed JSON. */
  body: string
  receivedAt: string
}

export const AERA_SIGNATURE_HEADER = 'x-aera-signature'
export const AERA_TIMESTAMP_HEADER = 'x-aera-timestamp'
export const WEBHOOK_TOLERANCE_SECONDS = 300

export function signWebhookBody(secret: string, timestamp: string, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`
}

/**
 * Validates HMAC-SHA256 signature and replay window. Throws WEBHOOK_SIGNATURE_INVALID.
 * Unsigned production webhooks are never accepted (blueprint §47).
 */
export function verifyWebhookSignature(secret: string, request: WebhookRequest): void {
  const signature = request.headers[AERA_SIGNATURE_HEADER]
  const timestamp = request.headers[AERA_TIMESTAMP_HEADER]
  if (!signature || !timestamp) {
    throw new ConnectorError('WEBHOOK_SIGNATURE_INVALID', 'Missing signature headers')
  }
  const sentAt = Number(timestamp)
  const now = Date.parse(request.receivedAt) / 1000
  if (!Number.isFinite(sentAt) || Math.abs(now - sentAt) > WEBHOOK_TOLERANCE_SECONDS) {
    throw new ConnectorError('WEBHOOK_SIGNATURE_INVALID', 'Signature timestamp outside tolerance')
  }
  const expected = Buffer.from(signWebhookBody(secret, timestamp, request.body))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new ConnectorError('WEBHOOK_SIGNATURE_INVALID', 'Signature mismatch')
  }
}
