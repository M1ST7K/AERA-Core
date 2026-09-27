import { describe, expect, it } from 'vitest'
import { createBuiltinConnectorRegistry } from './registry'
import { integrationCatalog, PHASE1_BUSINESS_PROVIDER_KEYS } from './catalog'

describe('integration catalog', () => {
  it('contains every first-wave business provider exactly once', () => {
    const catalog = integrationCatalog()
    const keys = catalog.map((entry) => entry.providerKey)
    expect(new Set(keys).size).toBe(keys.length)
    expect(PHASE1_BUSINESS_PROVIDER_KEYS).toHaveLength(20)
    for (const key of PHASE1_BUSINESS_PROVIDER_KEYS) {
      expect(keys).toContain(key)
    }
  })

  it('never exposes a planned provider as connectable or live-verified', () => {
    for (const entry of integrationCatalog().filter(
      (item) => item.implementationStatus === 'planned',
    )) {
      expect(entry.connectable).toBe(false)
      expect(entry.liveVerification).toBe('required')
      expect(entry.apiVersion).toBeNull()
      expect(entry.authMethods).toEqual([])
      expect(entry.supportedObjects).toEqual([])
      expect(entry.supportedMetrics).toEqual([])
      expect(Object.values(entry.sync).every((value) => value === false)).toBe(true)
      expect(entry.writeActionsEnabled).toBe(false)
    }
  })

  it('only marks a builtin connectable when the runtime can resolve its provider key', () => {
    const registry = createBuiltinConnectorRegistry()
    for (const entry of integrationCatalog().filter((item) => item.wave === 'builtin')) {
      if (entry.connectable) expect(registry.has(entry.providerKey)).toBe(true)
    }
  })

  it('registers the HubSpot adapter while keeping user connection disabled until OAuth is complete', () => {
    const registry = createBuiltinConnectorRegistry()
    const hubspot = integrationCatalog().find((item) => item.providerKey === 'hubspot')
    expect(registry.has('hubspot')).toBe(true)
    expect(hubspot).toMatchObject({
      implementationStatus: 'development',
      connectable: false,
      liveVerification: 'required',
      apiVersion: '2026-09',
    })
  })
})
