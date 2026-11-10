import { describe, expect, it } from 'vitest'
import { verifiedConnectLink } from './connect-verification'

const started = '2026-11-10T20:00:00.000Z'
describe('provider identity is not a webhook endpoint', () => {
  it('does not attest a Tilda/integrator account even after a token-verified event', () => {
    expect(verifiedConnectLink({
      method: 'integrator',
      attemptCreatedAt: started,
      lastWebhookAt: '2026-11-10T20:01:00Z',
    })).toBe(false)
  })
  it('requires a fresh delivery after this particular webhook attempt', () => {
    expect(verifiedConnectLink({ method: 'webhook', attemptCreatedAt: started })).toBe(false)
    expect(verifiedConnectLink({
      method: 'webhook',
      attemptCreatedAt: started,
      lastWebhookAt: '2026-11-10T19:59:59Z',
    })).toBe(false)
    expect(verifiedConnectLink({
      method: 'webhook',
      attemptCreatedAt: started,
      lastWebhookAt: '2026-11-10T20:00:01Z',
    })).toBe(true)
  })
  it('fails closed on malformed timestamps and leaves other verified paths alone', () => {
    expect(verifiedConnectLink({
      method: 'webhook', attemptCreatedAt: started, lastWebhookAt: 'not-a-date',
    })).toBe(false)
    expect(verifiedConnectLink({ method: 'oauth', attemptCreatedAt: started })).toBe(true)
    expect(verifiedConnectLink({ method: 'api_key', attemptCreatedAt: started })).toBe(true)
  })
})
