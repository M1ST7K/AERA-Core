import { parseTrackingEvent } from '@aera/connector-aera-tracking'
import { describe, expect, it } from 'vitest'
import { createTracker, type TrackerEnv } from './tracker'

function fakeEnv(overrides: Partial<TrackerEnv> = {}) {
  const store = new Map<string, string>()
  const sent: string[] = []
  const timers: Array<() => void> = []
  let t = Date.parse('2026-09-01T10:00:00Z')
  let seed = 1
  const env: TrackerEnv = {
    href: 'https://shop.example/landing?utm_source=instagram&utm_medium=social&gclid=abc&email=x@y.z',
    referrer: 'https://instagram.com/some/path?private=1',
    storage: { get: (k) => store.get(k) ?? null, set: (k, v) => void store.set(k, v) },
    send: async (_url, body) => {
      sent.push(body)
      return true
    },
    now: () => t,
    random: () => ((seed = (seed * 16807) % 2147483647) / 2147483647),
    schedule: (fn) => void timers.push(fn),
    ...overrides,
  }
  const runTimers = async () => {
    while (timers.length) {
      timers.shift()!()
      await Promise.resolve()
      await Promise.resolve()
    }
  }
  return { env, sent, store, runTimers, advance: (ms: number) => (t += ms) }
}

const config = { siteKey: 'demo-site', endpoint: 'https://api.example/v1/tracking/collect' }

describe('tracking snippet core', () => {
  it('emits events that the tracking connector accepts', async () => {
    const f = fakeEnv()
    const tracker = createTracker(config, f.env)
    tracker.pageView()
    const lead = tracker.leadId()
    tracker.formSubmit(lead)
    await f.runTimers()
    const batch = JSON.parse(f.sent[0]!) as { siteKey: string; events: unknown[] }
    expect(batch.siteKey).toBe('demo-site')
    expect(batch.events).toHaveLength(2)
    for (const e of batch.events) expect(parseTrackingEvent(e)).not.toBeNull()
    const [view, submit] = batch.events as Array<Record<string, unknown>>
    expect(view?.['utm']).toEqual({ source: 'instagram', medium: 'social' })
    expect(view?.['click_ids']).toEqual({ gclid: 'abc' })
    expect(submit?.['aera_lead_id']).toBe(lead)
    expect(view?.['aera_session_id']).toBe(submit?.['aera_session_id'])
  })

  it('strips query strings and paths that may contain personal data', async () => {
    const f = fakeEnv()
    createTracker(config, f.env).pageView()
    await f.runTimers()
    expect(f.sent[0]).not.toContain('email')
    expect(f.sent[0]).not.toContain('private')
    expect(f.sent[0]).toContain('"referrer":"https://instagram.com"')
    expect(f.sent[0]).toContain('"landing_page":"https://shop.example/landing"')
  })

  it('keeps first-touch attribution within a session and starts a new session after idle', async () => {
    const f = fakeEnv()
    const tracker = createTracker(config, f.env)
    const first = tracker.pageView()
    f.advance(10 * 60_000)
    const second = tracker.pageView()
    f.advance(31 * 60_000)
    const third = tracker.pageView()
    expect(second?.aera_session_id).toBe(first?.aera_session_id)
    expect(second?.utm).toEqual(first?.utm)
    expect(third?.aera_session_id).not.toBe(first?.aera_session_id)
  })

  it('retries failed sends with a bounded number of attempts and never throws', async () => {
    let calls = 0
    const f = fakeEnv({
      send: async () => {
        calls += 1
        throw new Error('network down')
      },
    })
    const tracker = createTracker({ ...config, maxRetries: 2 }, f.env)
    expect(() => tracker.pageView()).not.toThrow()
    await f.runTimers()
    expect(calls).toBe(3)
    expect(tracker.pending()).toBe(1)
  })

  it('survives broken storage', () => {
    const f = fakeEnv({
      storage: {
        get: () => {
          throw new Error('denied')
        },
        set: () => {
          throw new Error('denied')
        },
      },
    })
    expect(createTracker(config, f.env).pageView()).not.toBeNull()
  })
})
