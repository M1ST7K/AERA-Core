import type { CanonicalType } from './entities'

export const HEALTHCARE_V1_RESOURCE_TYPES = [
  'patient',
  'practitioner',
  'location',
  'appointment',
  'encounter',
  'service',
  'invoice',
  'payment',
  'referral',
  'schedule',
] as const

export type HealthcareV1ResourceType = (typeof HEALTHCARE_V1_RESOURCE_TYPES)[number]

/**
 * Only semantically safe v1 mappings live here. A connector may use these existing canonical
 * concepts without creating a parallel healthcare object model.
 *
 * Encounter, invoice, referral and schedule intentionally have no automatic mapping: their meaning
 * varies too much between providers. A provider that can express one of them as an existing
 * canonical concept must declare the corresponding canonical capability explicitly and document
 * the mapping in its connector.
 */
export const HEALTHCARE_V1_CANONICAL_MAPPING = {
  patient: 'customer',
  practitioner: 'staff_member',
  location: 'location',
  appointment: 'booking',
  service: 'product_or_service',
  payment: 'payment',
} as const satisfies Partial<Record<HealthcareV1ResourceType, CanonicalType>>

export function healthcareV1CanonicalType(resource: HealthcareV1ResourceType): CanonicalType | null {
  return (HEALTHCARE_V1_CANONICAL_MAPPING as Partial<Record<HealthcareV1ResourceType, CanonicalType>>)[
    resource
  ] ?? null
}

/** Restricted clinical content is outside the analytics-first healthcare v1 storage boundary. */
export const HEALTHCARE_V1_RESTRICTED_DATA = [
  'diagnoses',
  'clinical_notes',
  'treatment_history',
  'medications',
  'lab_values',
  'medical_images',
  'attachments',
] as const

export type HealthcareV1RestrictedData = (typeof HEALTHCARE_V1_RESTRICTED_DATA)[number]
