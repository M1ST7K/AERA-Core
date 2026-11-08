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
  /** Read-only task records from a connected external system. */
  externalTasks?: boolean
  services: boolean
  staff: boolean
  locations: boolean
  /** Website sessions/touchpoints (tracking or analytics sources). */
  webSessions: boolean
  /** Aggregated advertising performance (campaign/ad spend, impressions, clicks, conversions). */
  marketingPerformance: boolean
  /**
   * The source's marketing facts carry advertising spend (an ad cabinet). Spend metrics exist only
   * where some source declares this; an email platform's events never make spend look like 0.
   */
  adSpend: boolean

  /**
   * Healthcare identity references. This means a provider can expose a patient reference suitable
   * for analytics; it does not imply that AERA ingests diagnoses, notes or a medical record.
   */
  patients: boolean
  /** Healthcare practitioners/providers. Normalized as staff when the provider exposes them. */
  practitioners: boolean
  /** Appointment/scheduling records suitable for the canonical booking lifecycle. */
  appointments: boolean
  /** Completed/in-progress care encounters. No direct canonical type is implied by this flag. */
  encounters: boolean
  /** Invoice/billing documents. This is distinct from verified money movement (`payments`). */
  invoices: boolean
  /** Referral/source records beyond ordinary marketing attribution identifiers. */
  referrals: boolean
  /** Provider schedules/availability. No write-back is implied. */
  schedules: boolean
  /** CRM/retention campaigns or automated patient reactivation scenarios. */
  campaigns: boolean
  /** Communication delivery/status events (SMS, messaging, email, voice, etc.). */
  communications: boolean
  /** NPS/feedback aggregates or events. */
  nps: boolean
  /** Reputation/review aggregates or events. */
  reputation: boolean
  /** Loyalty state/benefit data. */
  loyalty: boolean
  /** Provider exposes a usable FHIR surface. Resource availability is still capability-gated. */
  fhir: boolean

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

export const HEALTHCARE_CAPABILITY_KEYS = [
  'patients',
  'practitioners',
  'appointments',
  'encounters',
  'invoices',
  'referrals',
  'schedules',
  'campaigns',
  'communications',
  'nps',
  'reputation',
  'loyalty',
  'fhir',
] as const satisfies readonly (keyof Omit<ConnectorCapabilities, 'writeBack'>)[]

export type HealthcareCapabilityKey = (typeof HEALTHCARE_CAPABILITY_KEYS)[number]

export const NO_CAPABILITIES: ConnectorCapabilities = {
  customers: false,
  leads: false,
  opportunities: false,
  bookings: false,
  orders: false,
  outcomes: false,
  payments: false,
  products: false,
  externalTasks: false,
  services: false,
  staff: false,
  locations: false,
  webSessions: false,
  marketingPerformance: false,
  adSpend: false,
  patients: false,
  practitioners: false,
  appointments: false,
  encounters: false,
  invoices: false,
  referrals: false,
  schedules: false,
  campaigns: false,
  communications: false,
  nps: false,
  reputation: false,
  loyalty: false,
  fhir: false,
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
  const capabilities: ConnectorCapabilities = {
    ...NO_CAPABILITIES,
    ...overrides,
    writeBack: { ...NO_CAPABILITIES.writeBack, ...overrides.writeBack },
  }

  // Safe canonical aliases keep existing metrics/testkit behaviour provider-agnostic. They do not
  // create extra data: they only state that a healthcare resource can satisfy an existing canonical
  // concept when a connector actually normalizes that resource.
  if (capabilities.patients) capabilities.customers = true
  if (capabilities.practitioners) capabilities.staff = true
  if (capabilities.appointments) capabilities.bookings = true
  if (capabilities.services) capabilities.products = true

  return capabilities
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
  'healthcare',
  'medical_crm',
  'laboratory',
  'imaging',
  'insurance',
  'telemedicine',
  'government_health',
  'other',
  'custom_api',
  'file_import',
] as const
export type ConnectionCategory = (typeof CONNECTION_CATEGORIES)[number]
