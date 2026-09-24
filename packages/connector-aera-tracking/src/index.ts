import {
  buildEnvelope,
  defineConnector,
  presentFieldsOf,
  readString,
  type ConnectorDefinition,
  type RawConnectorEvent,
} from '@aera/connector-sdk'
import { defineCapabilities, type IdentityMethod } from '@aera/domain'

export const AERA_TRACKING_KEY = 'aera-tracking'

/**
 * Wire format sent by the AERA tracking snippet (apps/tracking). One event per page view
 * or form/conversion step; the platform merges identifiers per session.
 */
export type TrackingEvent = {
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

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/
const TRACKING_EVENT_TYPES = new Set(['page_view', 'form_start', 'form_submit', 'conversion'])

export function parseTrackingEvent(input: unknown): TrackingEvent | null {
  if (!input || typeof input !== 'object') return null
  const e = input as Record<string, unknown>
  if (
    typeof e.site_key !== 'string' ||
    typeof e.aera_session_id !== 'string' ||
    !SESSION_ID_PATTERN.test(e.aera_session_id) ||
    typeof e.event_id !== 'string' ||
    typeof e.type !== 'string' ||
    !TRACKING_EVENT_TYPES.has(e.type) ||
    typeof e.occurred_at !== 'string' ||
    Number.isNaN(Date.parse(e.occurred_at))
  ) {
    return null
  }
  return e as unknown as TrackingEvent
}

export function trackingEventToRaw(event: TrackingEvent): RawConnectorEvent {
  const payload: Record<string, unknown> = {
    landing_page: event.landing_page,
    referrer: event.referrer,
    utm: event.utm ?? {},
    click_ids: event.click_ids ?? {},
    analytics_client_id: event.analytics_client_id,
    aera_lead_id: event.aera_lead_id,
    purchase_id: event.purchase_id,
  }
  return {
    providerEventId: event.event_id,
    providerEntityType: 'session',
    providerEntityId: event.aera_session_id,
    eventType: 'updated',
    occurredAt: event.occurred_at,
    payload,
  }
}

const TRACKING_CAPABILITIES = defineCapabilities({ webSessions: true })

/** First-party auxiliary connector. It never consumes a business-source slot. */
export const aeraTrackingConnector: ConnectorDefinition = defineConnector({
  key: AERA_TRACKING_KEY,
  displayName: 'AERA Tracking',
  version: '1.0.0',
  categories: ['other'],
  emits: ['web_session'],
  authStrategy: { kind: 'none' },
  capabilities: TRACKING_CAPABILITIES,

  async testConnection() {
    return { ok: true, accountDescriptor: 'AERA Tracking', capabilities: TRACKING_CAPABILITIES }
  },
  async startInitialSync(ctx) {
    return { cursor: null, historyFrom: ctx.historyFrom, resources: [] }
  },
  async runIncrementalSync() {
    return { events: [], nextCursor: null, hasMore: false }
  },

  async normalize({ envelope, payload }) {
    const identifiers: Array<{ method: IdentityMethod; value: string }> = []
    const leadId = readString(payload, 'aera_lead_id')
    const purchaseId = readString(payload, 'purchase_id')
    const clientId = readString(payload, 'analytics_client_id')
    if (leadId) identifiers.push({ method: 'aera_lead_id', value: leadId })
    if (purchaseId) identifiers.push({ method: 'purchase_id', value: purchaseId })
    if (clientId) identifiers.push({ method: 'analytics_client_id', value: clientId })
    const clickIds = (payload.click_ids ?? {}) as Record<string, string>
    for (const value of Object.values(clickIds)) identifiers.push({ method: 'click_id', value })

    const landingPage = readString(payload, 'landing_page')
    const referrer = readString(payload, 'referrer')
    return [
      buildEnvelope(envelope, {
        canonicalType: 'web_session',
        attributes: {
          utm: (payload.utm ?? {}) as Record<string, string>,
          clickIds,
          ...(landingPage ? { landingPage } : {}),
          ...(referrer ? { referrer } : {}),
          ...(clientId ? { analyticsClientId: clientId } : {}),
        },
        identifiers,
        presentFields: presentFieldsOf(payload),
      }),
    ]
  },
})
