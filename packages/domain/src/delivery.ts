/**
 * Provider-neutral result of a single outbound delivery attempt.
 * Durable queues remain owned by their domain (reports, automation, notifications); this type
 * only describes what the provider call proved so callers can apply one retry policy.
 */
export type DeliveryResult =
  | { kind: 'accepted'; providerMessageId: string }
  | { kind: 'retryable'; code: string | null }
  | { kind: 'rejected'; code: string | null }
  | { kind: 'unknown'; code: string | null }

export function acceptedDelivery(providerMessageId: string): DeliveryResult {
  const id = providerMessageId.trim()
  if (!id) return { kind: 'unknown', code: 'PROVIDER_MESSAGE_ID_MISSING' }
  return { kind: 'accepted', providerMessageId: id }
}

export function retryableDelivery(code: string | null = null): DeliveryResult {
  return { kind: 'retryable', code }
}

export function rejectedDelivery(code: string | null = null): DeliveryResult {
  return { kind: 'rejected', code }
}

export function unknownDelivery(code: string | null = null): DeliveryResult {
  return { kind: 'unknown', code }
}
