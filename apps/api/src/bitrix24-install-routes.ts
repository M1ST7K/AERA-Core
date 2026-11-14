import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { parseBitrixInstallForm, attestBitrixInstall, type BitrixInstallGrant, type BitrixInstallVerifier } from './bitrix24-install'
import type { Env } from './http'

const LIMIT = 32 * 1024
const CONTENT_TYPE = /^application\/x-www-form-urlencoded(?:;\s*charset=(?:UTF-8|utf-8))?$/i
export const BITRIX24_INSTALL_PATH = '/vendor/bitrix24/install'

export type Bitrix24InstallReceiver = {
  accept(grant: BitrixInstallGrant, eventSeconds: number,
    attestFresh: () => Promise<void>): Promise<void>
}

/**
 * Public event-only callback, never a customer login or OAuth browser flow.
 * The store attests app+member on the fixed OAuth host before storing a
 * per-member application token. Nothing in this route binds a workspace.
 */
export function registerBitrix24InstallRoutes(
  app: Hono<Env>,
  deps: { store: Bitrix24InstallReceiver; clientId: string; verifier?: BitrixInstallVerifier },
): void {
  app.use(BITRIX24_INSTALL_PATH, bodyLimit({
    maxSize: LIMIT,
    onError: () => new Response(null, { status: 413 }),
  }))
  app.post(BITRIX24_INSTALL_PATH, async (c) => {
    if (!CONTENT_TYPE.test(c.req.header('content-type') ?? ''))
      return c.body(null, 415)
    let form: URLSearchParams
    try { form = new URLSearchParams(await c.req.text()) }
    catch { return c.body(null, 400) }
    // Official Bitrix sends other system events to the same handler. Ack
    // unknown events without mutating an installation or minting a grant.
    const event = form.get('event')
    if (event !== 'ONAPPINSTALL' && event !== 'ONAPPUSERREADY')
      return c.body('OK', 200, { 'Cache-Control': 'no-store' })
    const ts = form.get('ts')
    if (!ts || !/^\d{10}$/.test(ts))
      return c.body(null, 400)
    try {
      const portal = form.get('auth[domain]') ?? ''
      const grant = parseBitrixInstallForm(form, portal)
      await deps.store.accept(grant, Number(ts), () =>
        attestBitrixInstall({
          portal: grant.portal,
          memberId: grant.memberId,
          applicationToken: grant.applicationToken,
          installerAccessToken: grant.installerAccessToken,
        }, deps.clientId, null, deps.verifier))
      return c.body('OK', 200, { 'Cache-Control': 'no-store' })
    } catch {
      // Never disclose the submitted application token, OAuth grant or
      // provider endpoint; invalid events must not affect customer status.
      return c.body(null, 403)
    }
  })
}
