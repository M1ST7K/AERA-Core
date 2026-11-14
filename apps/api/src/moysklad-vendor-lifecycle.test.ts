import { describe, expect, it } from 'vitest'
import {
  moyskladInstallationVendorStatus,
  nextMoyskladInstallation,
  parseMoyskladVendorLifecycle,
} from './moysklad-vendor-lifecycle'

const config = {
  appId: '146d9605-e646-489c-b8c0-403a341a396d',
  appUid: 'aera.aera',
  secretKey: 'test-only-fixture-without-production-secret',
}
const accountId = '00000000-0000-4000-8000-000000000003'
const installBody = {
  appUid: config.appUid,
  cause: 'Install',
  access: [
    {
      resource: 'https://api.moysklad.ru/api/remap/1.2',
      scope: ['custom'],
      permissions: { supply: { view: 'ALL' }, viewDashboard: true },
      access_token: 'test-not-real-customer-token',
    },
  ],
}

const lifecycle = (method: string, body: unknown, appId = config.appId, tenant = accountId) =>
  parseMoyskladVendorLifecycle(method, appId, tenant, body, config)

describe('MoySklad Vendor API lifecycle boundary after JWT verification', () => {
  it('validates app and account identity before processing a signed event', () => {
    const event = lifecycle('PUT', installBody)
    expect(lifecycle('PUT', installBody).accessTokens).toEqual(['test-not-real-customer-token'])
    expect(event).toMatchObject({
      appId: config.appId,
      accountId,
      action: 'install',
      accessTokens: ['test-not-real-customer-token'],
    })
    expect(() => lifecycle('PUT', installBody, '00000000-0000-4000-8000-000000000001')).toThrow(
      'MOYSKLAD_VENDOR_LIFECYCLE_INVALID',
    )
    expect(() => lifecycle('PUT', installBody, config.appId, 'invalid')).toThrow(
      'MOYSKLAD_VENDOR_LIFECYCLE_INVALID',
    )
    expect(() => lifecycle('PUT', { ...installBody, appUid: 'another.app' })).toThrow(
      'MOYSKLAD_VENDOR_LIFECYCLE_INVALID',
    )
    const { appUid: _omitted, ...withoutUid } = installBody
    expect(lifecycle('PUT', withoutUid).action).toBe('install')
  })

  it('accepts exactly two fixed first-party JSON API 1.2 resources, not arbitrary origins', () => {
    for (const resource of [
      'https://api.moysklad.ru/api/remap/1.2',
      'https://online.moysklad.ru/api/remap/1.2',
    ]) {
      expect(
        lifecycle('PUT', {
          ...installBody,
          access: [{ ...installBody.access[0], resource }],
        }).action,
      ).toBe('install')
    }
    for (const resource of [
      'https://api.moysklad.ru.evil.invalid/api/remap/1.2',
      'http://api.moysklad.ru/api/remap/1.2',
      'https://online.moysklad.ru/api/remap/1.3',
      'https://online.moysklad.ru/api/remap/1.2?token=bad',
    ]) {
      expect(() =>
        lifecycle('PUT', {
          ...installBody,
          access: [{ ...installBody.access[0], resource }],
        }),
      ).toThrow('MOYSKLAD_VENDOR_LIFECYCLE_INVALID')
    }
  })

  it('fails closed for partial/multiple grants, unknown lifecycle causes and bad methods', () => {
    for (const [method, body] of [
      ['PUT', { appUid: config.appUid, cause: 'Install', access: [] }],
      ['PUT', { ...installBody, access: [installBody.access[0], installBody.access[0]] }],
      ['PUT', { ...installBody, access: Array.from({ length: 17 }, () => installBody.access[0]) }],
      [
        'PUT',
        { ...installBody, access: [{ ...installBody.access[0], access_token: 'secret\nunsafe' }] },
      ],
      ['PUT', { ...installBody, access: [{ ...installBody.access[0], scope: ['admin'] }] }],
      [
        'PUT',
        {
          ...installBody,
          access: [
            { ...installBody.access[0], permissions: { supply: { view: 'ALL', update: 'ALL' } } },
          ],
        },
      ],
      [
        'PUT',
        {
          ...installBody,
          access: [{ ...installBody.access[0], resource: 'https://attacker.invalid' }],
        },
      ],
      [
        'PUT',
        {
          ...installBody,
          access: [
            {
              ...installBody.access[0],
              permissions: { supply: { view: 'ALL', unknownPrivilege: 'ALL' } },
            },
          ],
        },
      ],
      [
        'PUT',
        {
          ...installBody,
          access: [
            {
              ...installBody.access[0],
              permissions: { supply: { view: 'ALL', futureWrite: true } },
            },
          ],
        },
      ],
      [
        'PUT',
        {
          ...installBody,
          access: [{ ...installBody.access[0], permissions: { constructor: { view: 'ALL' } } }],
        },
      ],
      ['PUT', { ...installBody, cause: 'TariffChanged' }],
      ['PUT', { ...installBody, cause: 'Uninstall' }],
      ['POST', installBody],
      ['DELETE', { appUid: config.appUid, cause: 'Install' }],
      ['DELETE', { appUid: config.appUid, cause: 'Suspend', access: [{ access_token: 'x' }] }],
    ] as const) {
      expect(() => lifecycle(method, body)).toThrow('MOYSKLAD_VENDOR_LIFECYCLE_INVALID')
    }
  })

  it('holds all new/reinstalled tenants pending owner claim, without guessing AERA workspace', () => {
    const install = lifecycle('PUT', installBody)
    const unclaimed = nextMoyskladInstallation(null, install)
    expect(unclaimed).toEqual({
      appId: config.appId,
      accountId,
      phase: 'PENDING_OWNER_CLAIM',
      workspaceId: null,
    })
    expect(moyskladInstallationVendorStatus(unclaimed)).toBe('SettingsRequired')
    const claimed = { ...unclaimed, phase: 'ACTIVE' as const, workspaceId: 'ws_authorized_fixture' }
    expect(nextMoyskladInstallation(claimed, install)).toMatchObject({
      workspaceId: null,
      phase: 'PENDING_OWNER_CLAIM',
    })
  })

  it('isolates lifecycle states across revoke/suspend/reinstall and never resurrects grants', () => {
    const install = nextMoyskladInstallation(null, lifecycle('PUT', installBody))
    const active = { ...install, phase: 'ACTIVE' as const, workspaceId: 'ws_authorized_fixture' }
    const suspend = lifecycle('DELETE', { appUid: config.appUid, cause: 'Suspend' })
    const suspended = nextMoyskladInstallation(active, suspend)
    expect(suspended.phase).toBe('SUSPENDED')
    expect(moyskladInstallationVendorStatus(suspended)).toBe('Suspended')
    const resume = lifecycle('PUT', { ...installBody, cause: 'Resume' })
    expect(nextMoyskladInstallation(suspended, resume)).toMatchObject({
      phase: 'PENDING_OWNER_CLAIM',
      workspaceId: null,
    })
    // Resume with a newly issued Vendor token cannot retain the old tenant's
    // REST-source credential as ACTIVE. It must revoke and rebind by owner.
    const resumedActive = nextMoyskladInstallation(active, resume)
    expect(resumedActive).toMatchObject({
      phase: 'PENDING_OWNER_CLAIM',
      workspaceId: null,
    })
    expect(moyskladInstallationVendorStatus(resumedActive)).toBe('SettingsRequired')
    const removed = nextMoyskladInstallation(
      active,
      lifecycle('DELETE', { appUid: config.appUid, cause: 'Uninstall' }),
    )
    expect(removed).toMatchObject({ phase: 'UNINSTALLED', workspaceId: null })
    expect(moyskladInstallationVendorStatus(removed)).toBe('Uninstalled')
    expect(nextMoyskladInstallation(removed, lifecycle('PUT', installBody))).toMatchObject({
      phase: 'PENDING_OWNER_CLAIM',
      workspaceId: null,
    })
    expect(() =>
      nextMoyskladInstallation(
        { ...install, accountId: '00000000-0000-4000-8000-000000000004' },
        lifecycle('PUT', installBody),
      ),
    ).toThrow('MOYSKLAD_VENDOR_LIFECYCLE_INVALID')
  })
})
