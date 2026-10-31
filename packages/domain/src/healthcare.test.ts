import { describe, expect, it } from 'vitest'
import {
  HEALTHCARE_CAPABILITY_KEYS,
  NO_CAPABILITIES,
  defineCapabilities,
} from './capabilities'
import {
  HEALTHCARE_V1_CANONICAL_MAPPING,
  HEALTHCARE_V1_RESTRICTED_DATA,
  healthcareV1CanonicalType,
} from './healthcare'

describe('healthcare connector capabilities', () => {
  it('default to unsupported so missing healthcare data is never treated as present', () => {
    for (const capability of HEALTHCARE_CAPABILITY_KEYS) {
      expect(NO_CAPABILITIES[capability]).toBe(false)
    }
  })

  it('derives only the safe existing canonical aliases', () => {
    const capabilities = defineCapabilities({
      patients: true,
      practitioners: true,
      appointments: true,
      encounters: true,
      services: true,
      invoices: true,
      fhir: true,
    })

    expect(capabilities).toMatchObject({
      patients: true,
      customers: true,
      practitioners: true,
      staff: true,
      appointments: true,
      bookings: true,
      services: true,
      products: true,
      encounters: true,
      invoices: true,
      fhir: true,
    })

    expect(capabilities.orders).toBe(false)
    expect(capabilities.verifiedRevenue).toBe(false)
    expect(capabilities.writeBack).toEqual({
      createTask: false,
      updateEntity: false,
      createSegment: false,
    })
  })
})

describe('healthcare v1 canonical boundary', () => {
  it('maps only semantically safe operational resources', () => {
    expect(HEALTHCARE_V1_CANONICAL_MAPPING).toEqual({
      patient: 'customer',
      practitioner: 'staff_member',
      location: 'location',
      appointment: 'booking',
      service: 'product_or_service',
      payment: 'payment',
    })

    expect(healthcareV1CanonicalType('encounter')).toBeNull()
    expect(healthcareV1CanonicalType('invoice')).toBeNull()
    expect(healthcareV1CanonicalType('referral')).toBeNull()
    expect(healthcareV1CanonicalType('schedule')).toBeNull()
  })

  it('keeps restricted clinical content outside the analytics-first v1 contract', () => {
    expect(HEALTHCARE_V1_RESTRICTED_DATA).toEqual(
      expect.arrayContaining([
        'diagnoses',
        'clinical_notes',
        'treatment_history',
        'lab_values',
        'medical_images',
        'attachments',
      ]),
    )
  })
})
