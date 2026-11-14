import { describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { Env } from './http'
import {
  BITRIX24_INSTALL_PATH,
  registerBitrix24InstallRoutes,
  type Bitrix24InstallReceiver,
} from './bitrix24-install-routes'

const clientId = 'app.fixture_multiportal_test'
const portal = 'b24-ncybzo.bitrix24.ru'
const memberId = '1234567890abcdef1234567890abcdef'
const applicationToken = 'signed-app-token-for-this-member'
const installerAccessToken = 'installer-grant-fixture-token'
const base = {
  event: 'ONAPPINSTALL',
  ts: '1794667200',
  'auth[domain]': portal,
  'auth[member_id]': memberId,
  'auth[application_token]': applicationToken,
  'auth[access_token]': installerAccessToken,
  'auth[refresh_token]': 'fixture-refresh-grant-token',
  'auth[expires_in]': '3600',
  'auth[scope]': 'crm,user',
}

function setup(verify: (req: Request) => Promise<Response>) {
  const accepted = vi.fn<Bitrix24InstallReceiver['accept']>(async (_grant, _seconds, fresh) => {
    await fresh()
  })
  const app = new Hono<Env>().basePath('/v1')
  registerBitrix24InstallRoutes(app, { clientId, store: { accept: accepted }, verifier: verify })
  const send = (fields: Record<string, string>, contentType = 'application/x-www-form-urlencoded') =>
    app.request('/v1' + BITRIX24_INSTALL_PATH, {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: new URLSearchParams(fields).toString(),
    })
  return { send, accepted }
}

describe('Bitrix24 mass-market REST-only callback — no implicit AERA customer', () => {
  it('requires app+member attestation from official server before recording the first event', async () => {
    const verifier = vi.fn(async (req: Request) => {
      expect(req.url).toBe('https://oauth.bitrix24.tech/rest/app.info')
      expect(req.method).toBe('POST')
      expect(await req.text()).toBe(new URLSearchParams({ auth: installerAccessToken }).toString())
      return Response.json({ result: {
        client_id: clientId, install: { installed: true, member_id: memberId },
      } })
    })
    const { send, accepted } = setup(verifier)
    const response = await send(base)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('OK')
    expect(accepted).toHaveBeenCalledOnce()
    expect(accepted.mock.calls[0]![0]).toMatchObject({
      event: 'ONAPPINSTALL', portal, memberId,
      kind: 'installer', accessToken: installerAccessToken,
    })
    expect(accepted.mock.calls[0]![1]).toBe(Number(base.ts))
    expect(verifier).toHaveBeenCalledOnce()
  })

  it('denies foreign application and foreign member even with a working token', async () => {
    for (const result of [
      { client_id: 'app.another', install: { installed: true, member_id: memberId } },
      { client_id: clientId, install: { installed: true, member_id: 'anothermemberid123456' } },
      { client_id: clientId, install: { installed: false, member_id: memberId } },
    ]) {
      const { send } = setup(async () => Response.json({ result }))
      const response = await send(base)
      expect(response.status).toBe(403)
      expect(await response.text()).not.toContain(installerAccessToken)
    }
  })

  it('selects system grant from data, never from installer auth', async () => {
    const { send, accepted } = setup(async () => Response.json({ result: {
      client_id: clientId, install: { installed: true, member_id: memberId },
    } }))
    const response = await send({
      ...base, event: 'ONAPPUSERREADY',
      'data[member_id]': memberId,
      'data[client_endpoint]': 'https://' + portal + '/rest/',
      'data[access_token]': 'trusted-system-access-token',
      'data[refresh_token]': 'trusted-system-refresh-token',
      'data[expires_in]': '3600',
      'data[scope]': 'crm,user',
    })
    expect(response.status).toBe(200)
    expect(accepted.mock.calls[0]![0]).toMatchObject({
      kind: 'system', accessToken: 'trusted-system-access-token',
      refreshToken: 'trusted-system-refresh-token',
    })
  })

  it('rejects malformed payload, timestamp and cross-origin request metadata', async () => {
    const { send, accepted } = setup(async () => Response.json({ error: 'BAD_AUTH' }))
    expect((await send(base, 'application/json')).status).toBe(415)
    expect((await send({ ...base, ts: 'not-a-timestamp' })).status).toBe(400)
    expect((await send({ ...base, 'auth[domain]': '127.0.0.1' })).status).toBe(403)
    expect(accepted).toHaveBeenCalledTimes(1)
  })

  it('acknowledges unrelated events but never stores them; enforces a 32 KiB HTTP budget', async () => {
    const { send, accepted } = setup(async () => Response.json({}))
    expect((await send({ event: 'ONAPPUPDATE' })).status).toBe(200)
    expect(accepted).not.toHaveBeenCalled()
    expect((await send({ ...base, padding: 'x'.repeat(33_000) })).status).toBe(413)
    expect(accepted).not.toHaveBeenCalled()
  })
})
