import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import { compilePreset, presetById } from '@aera/connector-presets'
import {
  createRestConnector,
  requiredFieldsFor,
  restCapabilities,
  type EgressPolicy,
} from '@aera/connector-rest'
import { enqueueSyncJob } from '@aera/ingestion'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { DrizzleMoyskladVendorStore } from '@aera/db'
import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'
import {
  moyskladAdminFromUserContext,
  type MoyskladVendorAdminContext,
} from './moysklad-vendor-context'
import {
  probeMoyskladVendorRead,
  type MoyskladVendorReadError,
} from './moysklad-vendor-first-read'
import type { MoyskladVendorConfig } from './moysklad-vendor-auth'

const TICKET = /^[A-Za-z0-9_-]{43}$/
const MAX_SDK_TOKEN = 4096
const ADMIN_RATE = 30
const CLAIM_RATE = 10

export type MoyskladVendorOwnerDeps = {
  config: MoyskladVendorConfig
  store: DrizzleMoyskladVendorStore
  auth: AuthService
  runtime: IntegrationRuntime
  restEgress: EgressPolicy
  now?: () => Date
  /** QA seams, never passed in production. */
  verifyAdmin?: (token: string) => Promise<MoyskladVendorAdminContext>
  probe?: typeof probeMoyskladVendorRead
  onSyncEnqueued?: (workspaceId: string) => void
}

/**
 * True one-click Vendor flow:
 *  1) installed MoySklad iframe obtains an ephemeral SDK user-context token;
 *  2) backend exchanges it for a provider-attested admin account identity;
 *  3) SHA256-only ticket and pending install are joined in PostgreSQL;
 *  4) a separately authenticated AERA workspace owner consumes the ticket;
 *  5) first fixed read verifies Vendor app and account, then a native AERA
 *     REST business source + encrypted credential + mapping + initial sync is
 *     created, and the global installation binding atomically finalized.
 *
 * No human has to type a MoySklad username, password or API token.
 * The initial job is not a completed import; respond "syncing", not Connected.
 */
export function registerMoyskladVendorOwnerRoutes(
  app: Hono<Env>,
  deps: MoyskladVendorOwnerDeps,
) {
  const now = deps.now ?? (() => new Date())
  const admins = new RateLimiter(now, ADMIN_RATE, 60_000)
  const owners = new RateLimiter(now, CLAIM_RATE, 60_000)
  const verifyAdmin = deps.verifyAdmin ?? ((sdkToken: string) =>
    moyskladAdminFromUserContext(sdkToken, deps.config))
  const probe = deps.probe ?? probeMoyskladVendorRead

  app.use('/vendor/moysklad/admin-ticket', bodyLimit({
    maxSize: MAX_SDK_TOKEN + 512,
    onError: () => new Response(JSON.stringify({ error: { code: 'VENDOR_BODY_TOO_LARGE' } }),
      { status: 413, headers: { 'content-type': 'application/json' } }),
  }))

  // No AERA login here: the only authority is the one-time SDK token exchanged
  // against MoySklad's own Vendor API using our protected service JWT.
  app.post('/vendor/moysklad/admin-ticket', async (c) => {
    if (!admins.allow('moysklad-vendor-admin-ticket-global'))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const sdkToken = body['token']
    if (typeof sdkToken !== 'string' || sdkToken.length > MAX_SDK_TOKEN)
      throw new HttpError(400, 'VENDOR_CONTEXT_INVALID', 'errors.invalidBody')
    let admin: MoyskladVendorAdminContext
    try {
      admin = await verifyAdmin(sdkToken)
    } catch {
      throw new HttpError(403, 'VENDOR_ADMIN_REQUIRED', 'errors.forbidden')
    }
    let ticket: string
    try {
      ticket = await deps.store.issueAdminTicket(
        deps.config.appId, admin.accountId, admin.userUid, now(),
      )
    } catch (error) {
      if (error instanceof Error && error.message === 'MOYSKLAD_VENDOR_ALREADY_CONNECTED')
        throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
      throw new HttpError(409, 'VENDOR_INSTALL_NOT_READY', 'errors.conflict')
    }
    c.header('Cache-Control', 'no-store')
    c.header('Referrer-Policy', 'no-referrer')
    // Never put a secret in HTTP URL query or application logs: hash fragment
    // is not sent to the server. Website consumes & strips it before posting.
    return c.json({
      claimUrl: 'https://aera-platform.ru/ru/connect#ms-vendor-claim=' + ticket,
    }, 201)
  })

  const workspaceOwner = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.runtime.store.listMemberships(userId)).find(
      (m) => m.workspaceId === workspaceId && m.status === 'active',
    )
    if (!membership)
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (membership.role !== 'owner')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.runtime.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if (workspace.status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, workspaceId, repo, workspace }
  }

  app.post('/workspaces/:workspaceId/vendor/moysklad/claim', async (c) => {
    const { userId, workspaceId, repo, workspace } = await workspaceOwner(c)
    if (!owners.allow(userId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const ticket = body['ticket']
    if (typeof ticket !== 'string' || !TICKET.test(ticket))
      throw new HttpError(400, 'VENDOR_CLAIM_INVALID', 'errors.validation')
    let claim: Awaited<ReturnType<typeof deps.store.startOwnerClaim>>
    try {
      claim = await deps.store.startOwnerClaim(ticket, workspaceId, deps.config.appId, now())
    } catch {
      throw new HttpError(409, 'VENDOR_CLAIM_INVALID', 'errors.conflict')
    }

    let created: Awaited<ReturnType<typeof deps.runtime.addConnection>> | null = null
    try {
      const evidence = await probe(claim.accessToken, claim.accountId, deps.config)
      // The first provider read checks a valid server-signed installation
      // token and a matching admin-attested account. It is NOT data sync.
      if (evidence.initialSyncCompleted !== false)
        throw new Error('Invalid proof of initial sync')
      const preset = presetById('moysklad')
      if (!preset) throw new Error('MoySklad preset unavailable')
      const compiled = compilePreset(preset, {
        token: claim.accessToken,
        currency: workspace.baseCurrency || 'RUB',
      })
      const connector = createRestConnector({
        config: compiled.config,
        capabilities: restCapabilities(compiled.config, compiled.fieldMaps),
        policy: deps.restEgress,
      })

      // A second AERA source for this provider account within the same
      // workspace is an error. SQL partial UNIQUE handles races.
      const identity = 'account:moysklad:' + claim.accountId
      const existing = (await repo.listConnections()).find(
        (s) => s.health.status !== 'disconnected' &&
          s.sourceIdentity === 'rest-api:' + identity,
      )
      if (existing)
        throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')

      created = await deps.runtime.addConnection(repo, {
        connector,
        kind: 'business',
        displayName: 'МойСклад',
        accountDescriptor: 'МойСклад · официальное приложение',
        category: 'ecommerce',
        sourceIdentity: identity,
        credentials: { token: claim.accessToken },
        actorId: userId,
        config: compiled.config as unknown as Record<string, unknown>,
        mapping: {
          fieldMaps: compiled.fieldMaps,
          statusMaps: compiled.statusMaps,
          requiredFields: requiredFieldsFor(compiled.config, compiled.fieldMaps),
        },
        auditDetails: {
          vendorAppId: deps.config.appId,
          vendorProof: 'admin_user_context+application_first_read',
          vendorAccountId: claim.accountId,
        },
      })
      // Prepare durable work first; only after enqueue may the Vendor row
      // transition to ACTIVE. Sync is performed by the existing worker.
      const { job } = await enqueueSyncJob(repo, {
        id: 'initial_' + randomUUID(),
        connectionId: created.id,
        kind: 'initial',
        at: now().toISOString(),
      })
      await deps.store.finishOwnerClaim(claim, created.id, now())
      deps.onSyncEnqueued?.(workspaceId)
      c.header('Cache-Control', 'no-store')
      return c.json({
        status: 'syncing',
        connectionId: created.id,
        jobId: job.id,
        workspaceId,
        provider: 'moysklad',
        firstReadRows: evidence.rowsSampled,
        verifiedOwner: true,
      }, 201)
    } catch (error) {
      if (created) {
        // A source created before an aborted claim must never retain its token.
        // This is a best-effort compensation; Vendor status itself stays
        // pending and the worker must reject any disconnected source.
        try { await deps.runtime.removeConnection(repo, created.id, userId) }
        catch {
          await repo.deleteCredential(created.id).catch(() => undefined)
          const current = await repo.getConnection(created.id)
          if (current)
            await repo.saveConnection({ ...current,
              health: { ...current.health, status: 'disconnected' } }).catch(() => undefined)
        }
      }
      await deps.store.abortOwnerClaim(claim, now(), created?.id).catch(() => undefined)
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'MOYSKLAD_VENDOR_CLAIM_FAILED', 'errors.oauthExchangeFailed')
    }
  })
}
