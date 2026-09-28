/**
 * Capabilities drive behaviour. Categories ("CRM", "ERP", ...) are discovery metadata only
 * and must never change canonical behaviour (blueprint §12, §14).
 */
export type ConnectorCapabilities = {
  customers: boolean
  leads: boolean
  opportunities: boolean
  bookings: boolean
  orders: boolean
  outcomes: boolean
  payments: boolean
  products: boolean
  services: boolean
  staff: boolean
  locations: boolean
  /** Website sessions/touchpoints (tracking or analytics sources). */
  webSessions: boolean
  /** Deployments, incidents and telemetry metric observations from technical sources. */
  operationalSignals: boolean
  /** Campaign/day advertising performance observations: spend, delivery and conversions. */
  advertisingPerformance: boolean

  expectedValue: boolean
  verifiedRevenue: boolean

  webhooks: boolean
  polling: boolean
  historicalSync: boolean
  incrementalSync: boolean

  customFields: boolean
  customStatuses: boolean

  writeBack: {
    createTask: boolean
    updateEntity: boolean
    createSegment: boolean
  }
}

export const NO_CAPABILITIES: ConnectorCapabilities = {
  customers: false,
  leads: false,
  opportunities: false,
  bookings: false,
  orders: false,
  outcomes: false,
  payments: false,
  products: false,
  services: false,
  staff: false,
  locations: false,
  webSessions: false,
  operationalSignals: false,
  advertisingPerformance: false,
  expectedValue: false,
  verifiedRevenue: false,
  webhooks: false,
  polling: false,
  historicalSync: false,
  incrementalSync: false,
  customFields: false,
  customStatuses: false,
  writeBack: { createTask: false, updateEntity: false, createSegment: false },
}

export function defineCapabilities(
  overrides: Partial<Omit<ConnectorCapabilities, 'writeBack'>> & {
    writeBack?: Partial<ConnectorCapabilities['writeBack']>
  },
): ConnectorCapabilities {
  return {
    ...NO_CAPABILITIES,
    ...overrides,
    writeBack: { ...NO_CAPABILITIES.writeBack, ...overrides.writeBack },
  }
}

/** Discovery categories shown in the provider catalog. Metadata only. */
export const CONNECTION_CATEGORIES = [
  'crm',
  'sales',
  'orders',
  'erp',
  'bookings',
  'inventory',
  'payments',
  'advertising',
  'analytics',
  'call_tracking',
  'marketplace',
  'accounting',
  'observability',
  'support',
  'other',
  'custom_api',
  'file_import',
] as const
export type ConnectionCategory = (typeof CONNECTION_CATEGORIES)[number]
