/**
 * AERA tracking core (blueprint §30). Environment-agnostic so it can be tested without a
 * browser. It must never throw into, block, or slow down the host page.
 */

export type TrackerEvent = {
  site_key: string
  aera_session_id: string
  event_id: string
  type: 'page_view' | 'form_start' | 'form_submit' | 'conversion'
  occurred_at: string
  landing_page?: string
  referrer?: string
  utm?: Partial<Record<'source' | 'medium' | 'campaign' | 'content' | 'term', string>>
  click_ids?: Partial<Record<'gclid' | 'yclid' | 'fbclid', string>>
  analytics_client_id?: string
  aera_lead_id?: string
  purchase_id?: string
}

export type TrackerEnv = {
  href: string
  referrer: string
  storage: { get(key: string): string | null; set(key: string, value: string): void }
  /** Returns true when the batch was accepted by the transport. */
  send(url: string, body: string): Promise<boolean>
  now(): number
  random(): number
  schedule(fn: () => void, ms: number): void
}

export type TrackerConfig = {
  siteKey: string
  endpoint: string
  maxRetries?: number
  flushDelayMs?: number
}

const SESSION_KEY = 'aera_sid'
const SESSION_TOUCH_KEY = 'aera_sid_ts'
const ATTRIBUTION_KEY = 'aera_attr'
const SESSION_IDLE_MS = 30 * 60_000
const MAX_QUEUE = 100
const UTM_KEYS = ['source', 'medium', 'campaign', 'content', 'term'] as const
const CLICK_KEYS = ['gclid', 'yclid', 'fbclid'] as const

function randomId(env: TrackerEnv, prefix: string): string {
  let out = prefix
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (let i = 0; i < 20; i++) out += alphabet[Math.floor(env.random() * alphabet.length)]
  return out
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

type Attribution = Pick<TrackerEvent, 'landing_page' | 'referrer' | 'utm' | 'click_ids'>

function readAttribution(href: string, referrer: string): Attribution {
  const url = new URL(href)
  const utm: NonNullable<TrackerEvent['utm']> = {}
  for (const key of UTM_KEYS) {
    const value = url.searchParams.get(`utm_${key}`)
    if (value) utm[key] = value.slice(0, 200)
  }
  const clickIds: NonNullable<TrackerEvent['click_ids']> = {}
  for (const key of CLICK_KEYS) {
    const value = url.searchParams.get(key)
    if (value) clickIds[key] = value.slice(0, 200)
  }
  const out: Attribution = { landing_page: `${url.origin}${url.pathname}` }
  if (referrer) out.referrer = safe(() => new URL(referrer).origin, '')
  if (!out.referrer) delete out.referrer
  if (Object.keys(utm).length) out.utm = utm
  if (Object.keys(clickIds).length) out.click_ids = clickIds
  return out
}

export function createTracker(config: TrackerConfig, env: TrackerEnv) {
  const queue: TrackerEvent[] = []
  const maxRetries = config.maxRetries ?? 4
  let flushing = false
  let flushScheduled = false

  const session = (): { id: string; isNew: boolean } => {
    const t = env.now()
    const existing = safe(() => env.storage.get(SESSION_KEY), null)
    const touched = Number(safe(() => env.storage.get(SESSION_TOUCH_KEY), null) ?? 0)
    const isNew = !existing || t - touched > SESSION_IDLE_MS
    const id = isNew ? randomId(env, 's_') : existing
    safe(() => {
      env.storage.set(SESSION_KEY, id)
      env.storage.set(SESSION_TOUCH_KEY, String(t))
    }, undefined)
    return { id, isNew }
  }

  const attribution = (isNewSession: boolean): Attribution => {
    if (!isNewSession) {
      const stored = safe(() => env.storage.get(ATTRIBUTION_KEY), null)
      if (stored) return safe(() => JSON.parse(stored) as Attribution, {})
    }
    const fresh = safe(() => readAttribution(env.href, env.referrer), {})
    safe(() => env.storage.set(ATTRIBUTION_KEY, JSON.stringify(fresh)), undefined)
    return fresh
  }

  const flush = async (attempt = 0): Promise<void> => {
    if (flushing || queue.length === 0) return
    flushing = true
    const batch = queue.slice(0, 50)
    const ok = await env
      .send(config.endpoint, JSON.stringify({ siteKey: config.siteKey, events: batch }))
      .catch(() => false)
    flushing = false
    if (ok) {
      queue.splice(0, batch.length)
      if (queue.length) void flush()
      return
    }
    if (attempt < maxRetries)
      env.schedule(() => void flush(attempt + 1), Math.min(30_000, 1_000 * 2 ** attempt))
  }

  const scheduleFlush = () => {
    if (flushScheduled) return
    flushScheduled = true
    env.schedule(() => {
      flushScheduled = false
      void flush()
    }, config.flushDelayMs ?? 500)
  }

  const track = (type: TrackerEvent['type'], extra: Partial<TrackerEvent> = {}) =>
    safe(() => {
      const s = session()
      const event: TrackerEvent = {
        site_key: config.siteKey,
        aera_session_id: s.id,
        event_id: randomId(env, 'e_'),
        type,
        occurred_at: new Date(env.now()).toISOString(),
        ...attribution(s.isNew),
        ...extra,
      }
      if (queue.length >= MAX_QUEUE) queue.shift()
      queue.push(event)
      scheduleFlush()
      return event
    }, null)

  return {
    pageView: () => track('page_view'),
    formStart: () => track('form_start'),
    /** Generates the lead id that forms pass to the business system (hidden field). */
    leadId: () => randomId(env, 'l_'),
    formSubmit: (aeraLeadId: string) => track('form_submit', { aera_lead_id: aeraLeadId }),
    conversion: (purchaseId: string) => track('conversion', { purchase_id: purchaseId }),
    flush: () => flush(),
    pending: () => queue.length,
  }
}

export type Tracker = ReturnType<typeof createTracker>
