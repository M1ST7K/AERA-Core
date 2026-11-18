import { describe, expect, it } from 'vitest'
import {
  PRESETS,
  REGISTRATION_PHASES,
  planConnection,
  presetById,
  providerManifest,
  type ProviderManifest,
} from './index'

const manifest = (id: string): ProviderManifest => providerManifest(presetById(id)!)

describe('Smart Connect provider manifest', () => {
  it('describes every catalog system with at least one honest method', () => {
    for (const preset of PRESETS) {
      const m = providerManifest(preset)
      expect(m.supportedAuth.length, preset.id).toBeGreaterThan(0)
      expect(REGISTRATION_PHASES).toContain(m.registration)
    }
  })

  it('offers one-click amoCRM only when the server client is configured', () => {
    expect(planConnection(manifest('amocrm'), { delegatedConfigured: true })).toMatchObject({
      action: 'connect',
      method: 'oauth',
      writeAccess: true,
    })
    const fallback = planConnection(manifest('amocrm'), { delegatedConfigured: false })
    expect(fallback).toMatchObject({
      action: 'api_key',
      delegatedUnavailable: 'APP_NOT_CONFIGURED',
    })
  })

  it('offers Airtable and Shopify delegated consent only with server-side clients', () => {
    for (const provider of ['airtable', 'shopify']) {
      const reviewed = manifest(provider)
      expect(reviewed.registration).toBe('PRODUCTION_READY')
      expect(reviewed.writeAccess).toBe(false)
      const ready = planConnection(reviewed, { delegatedConfigured: true })
      expect(ready).toMatchObject({
        action: 'connect',
        method: 'oauth',
        writeAccess: false,
        alternatives: [{ action: 'api_key', method: 'api_key' }],
      })
      expect(ready.delegatedUnavailable).toBeUndefined()
      expect(planConnection(reviewed, { delegatedConfigured: false })).toMatchObject({
        action: 'api_key',
        method: 'api_key',
        delegatedUnavailable: 'APP_NOT_CONFIGURED',
      })
    }
  })

  it('offers Yandex OAuth consent only when the matching runtime client is configured', () => {
    for (const [id, writeAccess] of [
      ['yandex_metrica', false],
      ['yandex-direct', true],
    ] as const) {
      const reviewed = manifest(id)
      expect(reviewed.registration).toBe('PRODUCTION_READY')
      const live = planConnection(reviewed, { delegatedConfigured: true })
      expect(live).toMatchObject({
        providerId: id,
        action: 'connect',
        method: 'oauth',
        writeAccess,
      })
      expect(live.delegatedUnavailable).toBeUndefined()
      const noClient = planConnection(reviewed, { delegatedConfigured: false })
      expect(noClient).toMatchObject({
        providerId: id,
        action: 'api_key',
        method: 'api_key',
        delegatedUnavailable: 'APP_NOT_CONFIGURED',
      })
    }
    expect(manifest('yandex_metrica').registration).not.toBe('PRODUCTION_ACCEPTED')
    expect(manifest('yandex-direct').registration).not.toBe('PRODUCTION_ACCEPTED')
    expect(manifest('yandex-direct').registrationBlocker).toContain('Direct API approval')
  })

  it('sends Bitrix24 to the webhook key until the Market app is approved, even if configured', () => {
    const plan = planConnection(manifest('bitrix24'), { delegatedConfigured: true })
    expect(plan.action).toBe('api_key')
    expect(plan.delegatedUnavailable).toBe('APP_NOT_APPROVED')
    expect(plan.writeAccess).toBe(true)
  })

  it('uses the store approval screen for WooCommerce', () => {
    expect(planConnection(manifest('woocommerce'), { delegatedConfigured: true })).toMatchObject({
      action: 'install',
      method: 'provider_install',
      alternatives: [{ action: 'api_key', method: 'api_key' }],
    })
  })

  it('does not advertise unverified SQNS provider acceptance while offering manual read-only access', () => {
    const sqns = manifest('sqns')
    expect(sqns.dataClass).toBe('health')
    expect(sqns.registration).toBe('AUTH_METHOD_RESEARCHED')
    expect(sqns.registrationBlocker).toContain('first read not accepted')
    expect(planConnection(sqns, { delegatedConfigured: false })).toMatchObject({
      action: 'api_key',
      method: 'api_key',
      writeAccess: false,
    })
    expect(manifest('yclients').dataClass).toBe('business')
  })

  it('routes integrator-only systems through the integration platform', () => {
    const integrator = PRESETS.find((p) => p.method === 'integrator')!
    const plan = planConnection(providerManifest(integrator), { delegatedConfigured: false })
    expect(plan.action).toBe('integrator')
  })

  it('is deterministic', () => {
    const a = planConnection(manifest('hubspot'), { delegatedConfigured: true })
    const b = planConnection(manifest('hubspot'), { delegatedConfigured: true })
    expect(a).toEqual(b)
  })
})
