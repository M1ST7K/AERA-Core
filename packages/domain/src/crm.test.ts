import { describe, expect, it } from 'vitest'
import {
  canAccessCrmRecord,
  normalizeCrmDomain,
  validateCrmProperties,
  validateCrmPropertyValue,
  type CrmPropertyDefinition,
} from './crm'

const definition = (overrides: Partial<CrmPropertyDefinition>): CrmPropertyDefinition => ({
  id: 'prop_1',
  workspaceId: 'ws',
  objectType: 'deal',
  key: 'k',
  label: 'K',
  type: 'text',
  options: [],
  required: false,
  position: 0,
  archivedAt: null,
  createdAt: '2026-10-22T00:00:00.000Z',
  updatedAt: '2026-10-22T00:00:00.000Z',
  ...overrides,
})

describe('CRM property values', () => {
  it('accepts each type only in its own shape', () => {
    expect(validateCrmPropertyValue(definition({ type: 'number' }), 3.5)).toBeNull()
    expect(validateCrmPropertyValue(definition({ type: 'number' }), '3')).toBe('INVALID')
    expect(
      validateCrmPropertyValue(definition({ type: 'money' }), {
        amountMinor: 1000,
        currency: 'RUB',
      }),
    ).toBeNull()
    expect(
      validateCrmPropertyValue(definition({ type: 'money' }), {
        amountMinor: 10.5,
        currency: 'RUB',
      }),
    ).toBe('INVALID')
    expect(validateCrmPropertyValue(definition({ type: 'date' }), '2026-02-30')).toBe('INVALID')
    expect(validateCrmPropertyValue(definition({ type: 'date' }), '2026-02-28')).toBeNull()
    expect(
      validateCrmPropertyValue(definition({ type: 'datetime' }), '2026-02-28T10:00:00Z'),
    ).toBeNull()
    const options = [{ value: 'a', label: 'A' }]
    expect(validateCrmPropertyValue(definition({ type: 'enum', options }), 'b')).toBe('INVALID')
    expect(validateCrmPropertyValue(definition({ type: 'multi_enum', options }), ['a', 'a'])).toBe(
      'INVALID',
    )
    expect(validateCrmPropertyValue(definition({ type: 'url' }), 'javascript:alert(1)')).toBe(
      'INVALID',
    )
  })

  it('reports required, unknown and archived properties', () => {
    const definitions = [
      definition({ key: 'need', required: true }),
      definition({ id: 'prop_2', key: 'old', archivedAt: '2026-10-22T00:00:00.000Z' }),
    ]
    expect(validateCrmProperties(definitions, { old: 'x', nope: 1 }, { creating: true })).toEqual({
      need: 'REQUIRED',
      old: 'ARCHIVED',
      nope: 'UNKNOWN',
    })
    expect(validateCrmProperties(definitions, {}, { creating: false })).toEqual({})
  })
})

describe('CRM record access', () => {
  it('lets members read and write but not delete or export', () => {
    expect(canAccessCrmRecord('member', 'read')).toBe(true)
    expect(canAccessCrmRecord('member', 'update')).toBe(true)
    expect(canAccessCrmRecord('member', 'delete')).toBe(false)
    expect(canAccessCrmRecord('member', 'export')).toBe(false)
    expect(canAccessCrmRecord('admin', 'delete')).toBe(true)
  })
})

describe('company domains', () => {
  it('normalizes URLs to a bare domain', () => {
    expect(normalizeCrmDomain('https://www.Example.com/path?q=1')).toBe('example.com')
    expect(normalizeCrmDomain('not a domain')).toBeNull()
  })
})
