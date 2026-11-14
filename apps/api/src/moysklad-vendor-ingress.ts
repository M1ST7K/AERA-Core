import { createHash } from 'node:crypto'
import type { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { VendorAtomicTransaction } from '@aera/db'
import {
  isExpectedMoyskladAppId,
  MoyskladVendorAuthError,
  verifyMoyskladVendorJwt,
  type MoyskladVendorConfig,
} from './moysklad-vendor-auth'
import {
  moyskladInstallationVendorStatus,
  nextMoyskladInstallation,
  parseMoyskladVendorLifecycle,
} from './moysklad-vendor-lifecycle'
import type { Env } from './http'

const MAX_BODY_BYTES = 32 * 1024
const REQUEST_ID = /^[A-Za-z0-9_.:-]{8,128}$/
const CONTENT_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i

export type MoyskladVendorIngressStore = {
  atomic<T>(work: (transaction: VendorAtomicTransaction) => Promise<T>): Promise<T>
}

function error(status: 400 | 401 | 404 | 409 | 413 | 422 | 503, code: string) {
  return new Response(JSON.stringify({ error: { code } }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

/**
 * Real Vendor API callback ingress: provider signature/replay is not an AERA owner login.
 * Even a valid install remains encrypted and PENDING_OWNER_CLAIM; it cannot sync.
 *
 * Set the Vendor descriptor endpointBase to https://api.aera-platform.ru/v1.
 * MoySklad appends the OFFICIAL /api/moysklad/vendor/1.0/apps/{appId}/{accountId}
 * protocol suffix. The former short /vendor/moysklad/apps path was NOT callable
 * by MoySklad's descriptor convention and must not be advertised as production.
 */
export function registerMoyskladVendorIngress(
  app: Hono<Env>,
  deps: {
    config: MoyskladVendorConfig
    store: MoyskladVendorIngressStore
    now?: () => Date
  },
) {
  app.use(
    '/api/moysklad/vendor/1.0/*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => error(413, 'VENDOR_BODY_TOO_LARGE'),
    }),
  )

  app.on(['PUT', 'DELETE'], '/api/moysklad/vendor/1.0/apps/:appId/:accountId', async (c) => {
    const appId = c.req.param('appId')
    const accountId = c.req.param('accountId')
    if (
      !isExpectedMoyskladAppId(appId, deps.config) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(accountId)
    )
      return error(404, 'VENDOR_ROUTE_UNKNOWN')

    const authorization = c.req.header('authorization')
    // The official header contains underscores. Some reverse proxies normalize
    // it to hyphens; accept either, but refuse inconsistent duplicates.
    const officialReqId = c.req.header('x_lognex_requestid')
    const normalizedReqId = c.req.header('x-lognex-requestid')
    if (officialReqId && normalizedReqId && officialReqId !== normalizedReqId)
      return error(400, 'VENDOR_REQUEST_ID_INVALID')
    const reqId = officialReqId ?? normalizedReqId
    const type = c.req.header('content-type')
    if (!type || !CONTENT_TYPE.test(type)) return error(400, 'VENDOR_CONTENT_TYPE_INVALID')
    // Official Vendor API always supplies an ID; without it we cannot safely
    // acknowledge an HTTP retry after an upstream response is lost.
    if (!reqId || !REQUEST_ID.test(reqId))
      return error(400, 'VENDOR_REQUEST_ID_INVALID')

    // bodyLimit guards streams; reject claimed-size violations before materialization.
    const length = c.req.header('content-length')
    if (length && (!/^\d{1,8}$/.test(length) || Number(length) > MAX_BODY_BYTES))
      return error(413, 'VENDOR_BODY_TOO_LARGE')
    let raw: string
    try {
      raw = await c.req.text()
      if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES)
        return error(413, 'VENDOR_BODY_TOO_LARGE')
    } catch {
      return error(400, 'VENDOR_BODY_INVALID')
    }

    let payload: unknown
    try {
      payload = JSON.parse(raw)
    } catch {
      return error(400, 'VENDOR_BODY_INVALID')
    }

    try {
      // A provider retry reuses X_Lognex_RequestId; its signed JWT may have
      // the SAME or a NEW jti. Store only a SHA-256 request fingerprint, never
      // access tokens. Full body equality means no mismatched grant can replay.
      const fingerprint = reqId ? createHash('sha256').update(JSON.stringify([
        c.req.method, appId.toLowerCase(), accountId.toLowerCase(), raw,
      ])).digest('hex') : null
      const status = await deps.store.atomic(async (tx) => {
        const at = deps.now?.() ?? new Date()
        if (reqId) {
          // Verify signature AND expiry before reading any prior receipt. This
          // dry verification does not consume the one-time JTI: a genuine retry
          // may carry the same signed JWT. A new request still consumes it below.
          await verifyMoyskladVendorJwt(authorization, deps.config, {
            consumeUniqueJti: async () => true,
          }, at)
          const prior = await tx.getCommittedRequest(reqId)
          if (prior) {
            if (!fingerprint || prior.fingerprint !== fingerprint ||
                !['SettingsRequired', 'Activated', 'Suspended', 'Uninstalled'].includes(prior.status ?? ''))
              throw new MoyskladVendorAuthError('VENDOR_JWT_REPLAY')
            return prior.status!
          }
        }
        // For first delivery, JTI and the completed request receipt are
        // persisted atomically with the installation and sealed credential.
        await verifyMoyskladVendorJwt(authorization, deps.config, tx, at)
        const event = parseMoyskladVendorLifecycle(
          c.req.method, appId, accountId, payload, deps.config,
        )
        const previous = await tx.get(event.appId, event.accountId)
        let result: 'SettingsRequired' | 'Activated' | 'Suspended' | 'Uninstalled'
        if (event.action === 'uninstall' && (!previous || previous.phase === 'UNINSTALLED'))
          result = 'Uninstalled'
        else if (event.action === 'suspend' &&
          (!previous || previous.phase === 'SUSPENDED' || previous.phase === 'UNINSTALLED'))
          result = previous?.phase === 'UNINSTALLED' ? 'Uninstalled' : 'Suspended'
        else {
          const state = nextMoyskladInstallation(previous, event)
          await tx.write(state, event.accessTokens)
          result = moyskladInstallationVendorStatus(state)
        }
        if (reqId && (!fingerprint || !(await tx.recordCommittedRequest(reqId, fingerprint, result))))
          throw new MoyskladVendorAuthError('VENDOR_JWT_REPLAY')
        return result
      })
      if (c.req.method === 'DELETE')
        return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } })
      return new Response(JSON.stringify({ status }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      })
    } catch (e) {
      if (e instanceof MoyskladVendorAuthError)
        return error(
          e.code === 'VENDOR_JWT_REPLAY' ? 409 : 401,
          e.code === 'VENDOR_JWT_REPLAY' ? 'VENDOR_REPLAY' : 'VENDOR_AUTH_INVALID',
        )
      if (e instanceof Error && e.message === 'MOYSKLAD_VENDOR_LIFECYCLE_INVALID')
        return error(422, 'VENDOR_LIFECYCLE_INVALID')
      // Never echo provider body, bearer token or DB exception to the caller.
      return error(503, 'VENDOR_INGRESS_UNAVAILABLE')
    }
  })
}
