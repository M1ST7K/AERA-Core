/**
 * A generated endpoint and a provider connection are different facts.
 * Integrators (Tilda and others) cannot establish provider identity from the
 * generic webhook's secret alone. Ordinary AERA webhooks require a new accepted
 * delivery, not stale health from a previous connect attempt.
 */
export function verifiedConnectLink(input: {
  method: string
  attemptCreatedAt: string
  lastWebhookAt?: string
}): boolean {
  if (input.method === 'integrator') return false
  if (input.method !== 'webhook') return true
  const started = Date.parse(input.attemptCreatedAt)
  const delivered = Date.parse(input.lastWebhookAt ?? '')
  return Number.isFinite(started) && Number.isFinite(delivered) && delivered >= started
}
