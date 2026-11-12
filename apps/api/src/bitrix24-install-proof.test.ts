import { describe, expect, it } from 'vitest'
import {
  bitrixGrantSlot,
  parseBitrixInstallNotification,
  verifyBitrixInstallAppInfo,
} from './bitrix24-install-proof'

const member = 'f'.repeat(32)
const clientId = 'app.test-client'
const auth = {
  application_token: 'test-application-token-value-123456',
  member_id: member,
  domain: 'test.bitrix24.ru',
  access_token: 'installer-access-token',
  refresh_token: 'installer-refresh-token',
  expires_in: 3600,
}
const verified = { result: { client_id: clientId, install: { installed: true, member_id: member } } }

describe('Bitrix24 REST-only installation notification: parsing is not trust', () => {
  it('separates installer and system-user credentials and slots', () => {
    const installed = parseBitrixInstallNotification({ event: 'ONAPPINSTALL', auth })
    expect(installed.grant).toEqual({
      accessToken: auth.access_token,
      refreshToken: auth.refresh_token,
      expiresIn: 3600,
    })
    const user = parseBitrixInstallNotification({
      event: 'ONAPPUSERREADY',
      auth,
      data: { access_token: 'system-access', refresh_token: 'system-refresh', expires_in: '3600' },
    })
    expect(user.grant).toEqual({ accessToken: 'system-access', refreshToken: 'system-refresh', expiresIn: 3600 })
    expect(bitrixGrantSlot(installed)).not.toBe(bitrixGrantSlot(user))
    expect(bitrixGrantSlot(user)).toBe(member + ':ONAPPUSERREADY')
    expect(user).not.toHaveProperty('workspaceId')
  })

  it('accepts omitted user grants without changing the installed employee grant', () => {
    const user = parseBitrixInstallNotification({ event: 'ONAPPUSERREADY', auth, data: {} })
    expect(user.grant).toBeNull()
    expect(user.installerAccessToken).toBe(auth.access_token)
  })

  it('rejects forged, malformed, incomplete and unscoped public callbacks', () => {
    for (const body of [
      {},
      { event: 'ONAPPINSTALL' },
      { event: 'ONAPPUNINSTALL', auth },
      { event: 'ONAPPINSTALL', auth: { ...auth, application_token: '' } },
      { event: 'ONAPPINSTALL', auth: { ...auth, member_id: 'bad' } },
      { event: 'ONAPPINSTALL', auth: { ...auth, domain: 'internal.example' } },
      { event: 'ONAPPINSTALL', auth: { ...auth, access_token: undefined } },
      { event: 'ONAPPINSTALL', auth: { ...auth, refresh_token: undefined } },
      { event: 'ONAPPINSTALL', auth: { ...auth, expires_in: 999999999 } },
    ]) {
      expect(() => parseBitrixInstallNotification(body)).toThrow('BITRIX_INSTALL_UNTRUSTED')
    }
  })

  it('requires trusted app.info client ID, member ID and installed=true before any persistence', () => {
    const parsed = parseBitrixInstallNotification({ event: 'ONAPPINSTALL', auth })
    expect(() => verifyBitrixInstallAppInfo(parsed, clientId, verified)).not.toThrow()
    expect(() => verifyBitrixInstallAppInfo(parsed, 'app.other', verified)).toThrow('BITRIX_INSTALL_UNTRUSTED')
    expect(() => verifyBitrixInstallAppInfo(parsed, clientId, {
      result: { client_id: clientId, install: { installed: true, member_id: 'a'.repeat(32) } },
    })).toThrow('BITRIX_INSTALL_UNTRUSTED')
    expect(() => verifyBitrixInstallAppInfo(parsed, clientId, {
      result: { client_id: clientId, install: { installed: false, member_id: member } },
    })).toThrow('BITRIX_INSTALL_UNTRUSTED')
    expect(() => verifyBitrixInstallAppInfo(parsed, clientId, null)).toThrow('BITRIX_INSTALL_UNTRUSTED')
  })
})
