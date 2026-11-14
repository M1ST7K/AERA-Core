import { describe, expect, it } from 'vitest'
import { attestBitrixInstall, parseBitrixInstallEvent, parseBitrixInstallForm, BitrixInstallError } from './bitrix24-install'

const portal = 'b24-ncybzo.bitrix24.ru'
const clientId = 'app.test-id'
const installerAccessToken = 'installer-access-token-not-real'
const installed = {
  event: 'ONAPPINSTALL',
  auth: {
    domain: portal,
    member_id: 'member_id_example_12345678',
    application_token: 'application-token-example-long',
    access_token: installerAccessToken,
    refresh_token: 'refresh-token-employee-long',
    expires_in: '3600',
    scope: 'crm,user',
  },
  data: {},
}
const system = {
  event: 'ONAPPUSERREADY',
  auth: installed.auth,
  data: {
    member_id: installed.auth.member_id,
    client_endpoint: 'https://' + portal + '/rest/',
    access_token: 'system-user-access-token-long',
    refresh_token: 'system-user-refresh-token-long',
    expires_in: '3600',
    scope: 'crm,user',
  },
}

describe('Bitrix24 REST-only installation attestation', () => {
  it('parses employee and system-user credentials separately', () => {
    const first = parseBitrixInstallEvent(installed, portal)
    const second = parseBitrixInstallEvent(system, portal)
    expect(first.kind).toBe('installer')
    expect(first.accessToken).toBe(installerAccessToken)
    expect(second.kind).toBe('system')
    expect(second.accessToken).toBe(system.data.access_token)
    expect(second.refreshToken).toBe(system.data.refresh_token)
    expect(second.memberId).toBe(first.memberId)
    expect(second.scope).toEqual(['crm', 'user'])
  })

  it('blocks spoofed portals, missing auth and improperly shaped system user payloads', () => {
    const invalid = [
      { ...installed, auth: { ...installed.auth, domain: 'localhost' } },
      { ...installed, auth: { ...installed.auth, domain: 'b24-ncybzo.bitrix24.ru.attacker.invalid' } },
      { ...installed, auth: { ...installed.auth, domain: 'other.bitrix24.ru' } },
      { ...installed, auth: { ...installed.auth, application_token: '' } },
      { ...installed, auth: { ...installed.auth, scope: 'crm,*' } },
      { ...system, data: {} },
      { ...system, data: { ...system.data, member_id: 'other_account_1234567890' } },
      { ...system, data: { ...system.data, client_endpoint: 'https://attacker.invalid/rest/' } },
      { ...installed, auth: { ...installed.auth, expires_in: '0' } },
      { ...installed, auth: { ...installed.auth, expires_in: '3600s' } },
      { ...installed, auth: { ...installed.auth, expires_in: '9999999999999' } },
      { ...installed, event: 'ONAPPUNINSTALL' },
    ]
    for (const payload of invalid)
      expect(() => parseBitrixInstallEvent(payload, portal)).toThrow(BitrixInstallError)
  })

  it('preserves existing grants when Bitrix sends an install or system event without tokens', async () => {
    const noGrant = parseBitrixInstallEvent({
      ...installed,
      auth: { ...installed.auth,
        access_token: undefined, refresh_token: undefined, expires_in: undefined, scope: undefined },
    }, portal)
    expect(noGrant.kind).toBe('installer')
    expect(noGrant.accessToken).toBeNull()
    expect(noGrant.refreshToken).toBeNull()
    expect(noGrant.expiresIn).toBeNull()
    expect(noGrant.scope).toEqual([])

    const systemNoGrant = parseBitrixInstallEvent({
      ...system,
      data: { member_id: installed.auth.member_id,
        client_endpoint: 'https://' + portal + '/rest/' },
    }, portal)
    expect(systemNoGrant.kind).toBe('system')
    expect(systemNoGrant.accessToken).toBeNull()
    expect(systemNoGrant.refreshToken).toBeNull()

    expect(() => parseBitrixInstallEvent({
      ...installed,
      auth: { ...installed.auth, refresh_token: undefined },
    }, portal)).toThrow(BitrixInstallError)
    await expect(attestBitrixInstall({
      portal,
      memberId: noGrant.memberId,
      applicationToken: noGrant.applicationToken,
      installerAccessToken: noGrant.installerAccessToken,
    }, clientId, noGrant.applicationToken)).resolves.toBeUndefined()
  })

  it('parses real URL-encoded nested form without prototype pollution or duplicate-key overrides', () => {
    const form = new URLSearchParams({
      event: 'ONAPPUSERREADY',
      'auth[domain]': portal,
      'auth[member_id]': installed.auth.member_id,
      'auth[application_token]': installed.auth.application_token,
      'data[member_id]': installed.auth.member_id,
      'data[client_endpoint]': 'https://' + portal + '/rest/',
      'data[access_token]': system.data.access_token,
      'data[refresh_token]': system.data.refresh_token,
      'data[expires_in]': '3600',
      'data[scope]': 'crm,user',
    })
    const parsed = parseBitrixInstallForm(form, portal)
    expect(parsed.kind).toBe('system')
    expect(parsed.installerAccessToken).toBeNull()
    expect(parsed.expiresIn).toBe(3600)
    expect(parsed.memberId).toBe(installed.auth.member_id)
    form.append('auth[member_id]', 'an-attacker-tenant')
    expect(() => parseBitrixInstallForm(form, portal)).toThrow(BitrixInstallError)
    form.delete('auth[member_id]')
    form.append('auth[member_id]', installed.auth.member_id)
    form.set('data[client_endpoint]', 'https://attacker.invalid/')
    expect(() => parseBitrixInstallForm(form, portal)).toThrow(BitrixInstallError)
  })

  it('accepts verified later system-user event without employee token but blocks unverified first event', async () => {
    const grant = parseBitrixInstallEvent({
      ...system, auth: { ...system.auth, access_token: undefined },
    }, portal)
    expect(grant.installerAccessToken).toBeNull()
    const proof = {
      portal: grant.portal,
      memberId: grant.memberId,
      applicationToken: grant.applicationToken,
      installerAccessToken: grant.installerAccessToken,
    }
    await expect(attestBitrixInstall(proof, clientId, proof.applicationToken))
      .resolves.toBeUndefined()
    await expect(attestBitrixInstall(proof, clientId, null))
      .rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
  })

  it('attests first install on official OAuth app.info with exact application and member binding', async () => {
    let called = 0
    const proof = {
      portal,
      memberId: installed.auth.member_id,
      applicationToken: installed.auth.application_token,
      installerAccessToken,
    }
    await expect(attestBitrixInstall(proof, clientId, null, async request => {
      called += 1
      expect(request.url).toBe('https://oauth.bitrix24.tech/rest/app.info')
      expect(request.method).toBe('POST')
      expect(request.redirect).toBe('error')
      expect(await request.text()).toBe(new URLSearchParams({ auth: installerAccessToken }).toString())
      expect(request.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      return Response.json({ result: { client_id: clientId, install: { installed: true, member_id: proof.memberId } } })
    })).resolves.toBeUndefined()
    expect(called).toBe(1)
  })

  it('rejects first install without provider proof, never allows an attacker endpoint', async () => {
    const proof = {
      portal,
      memberId: installed.auth.member_id,
      applicationToken: installed.auth.application_token,
      installerAccessToken,
    }
    await expect(attestBitrixInstall(proof, clientId, null, async () => Response.json({
      error: 'INVALID_CREDENTIALS',
    }))).rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    await expect(attestBitrixInstall(proof, clientId, null, async () => new Response('error', { status: 403 })))
      .rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    await expect(attestBitrixInstall({ ...proof, portal: '169.254.169.254' }, clientId, null, async () => {
      throw new Error('should not call transport')
    })).rejects.toMatchObject({ code: 'BITRIX_INSTALL_INVALID' })
  })

  it('requires exact saved application token for subsequent events without network access', async () => {
    const proof = {
      portal,
      memberId: installed.auth.member_id,
      applicationToken: installed.auth.application_token,
      installerAccessToken,
    }
    await expect(attestBitrixInstall(proof, clientId, proof.applicationToken, async () => {
      throw new Error('should not probe')
    })).resolves.toBeUndefined()
    await expect(attestBitrixInstall(proof, clientId, 'rotated-app-token-example', async () =>
      Response.json({ result: { client_id: clientId, install: { installed: true, member_id: proof.memberId } } }),
    )).resolves.toBeUndefined()
    await expect(attestBitrixInstall(proof, clientId, null, async () =>
      Response.json({ result: { client_id: 'some-other-app', install: { installed: true, member_id: proof.memberId } } }),
    )).rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    await expect(attestBitrixInstall(proof, clientId, null, async () =>
      Response.json({ result: { client_id: clientId, install: { installed: false, member_id: proof.memberId } } }),
    )).rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    await expect(attestBitrixInstall(proof, clientId, null, async () =>
      Response.json({ result: { CODE: clientId, INSTALLED: true } }),
    )).rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    await expect(attestBitrixInstall(proof, clientId, null, async () =>
      Response.json({ result: { client_id: clientId, install: { installed: true, member_id: 'another_member_example_1234567' } } }),
    )).rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    // Upstream must never be able to force unbounded JSON buffering by omitting
    // Content-Length, which commonly happens with chunked responses.
    await expect(attestBitrixInstall(proof, clientId, null, async () =>
      new Response(' '.repeat(32_769) + JSON.stringify({ result: { client_id: clientId, install: { installed: true, member_id: proof.memberId } } }), {
        headers: { 'content-type': 'application/json' },
      }),
    )).rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    await expect(attestBitrixInstall(proof, clientId, null, async () =>
      new Response(JSON.stringify({ result: { client_id: clientId, install: { installed: true, member_id: proof.memberId } } }), {
        headers: { 'content-length': '999999' },
      }),
    )).rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
    await expect(attestBitrixInstall(proof, clientId, 'different-application-token-long', async () => Response.json({ error: 'UNVERIFIED' })))
      .rejects.toMatchObject({ code: 'BITRIX_INSTALL_UNVERIFIED' })
  })
})
