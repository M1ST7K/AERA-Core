import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import { defineCapabilities, type Connection } from '@aera/domain'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { bearer, HttpError, jsonObject, type Env } from './http'
import { RateLimiter } from './rate-limit'
import {
  type WazzupLabelConfig,
  wazzupLabelCodeExchange,
  wazzupLabelRefresh,
} from './wazzup-label-oauth'
import {
  startWazzupLabelGrant,
  verifyWazzupLabelGrant,
  consumeWazzupLabelGrant,
  wazzupLabelGrantPkceVerifier,
  WazzupLabelStateError,
} from './wazzup-label-state'
import {
  exchangeWazzupLabelTokens,
  WazzupLabelExchangeError,
  type WazzupLabelExchangeFailure,
} from './wazzup-label-token-http'
import {
  readWazzupLabelContacts,
  type WazzupContact,
} from './wazzup-label-contacts-import'
import { WazzupLabelContactSnapshot } from './wazzup-label-contact-snapshot'
import { subscribeWazzupLabelWebhooks, deleteWazzupLabelWebhooks } from './wazzup-label-webhooks'
import { reconcileWazzupLabelWebhooks } from './wazzup-label-webhook-reconcile'
import { parseWazzupLabelMessageAdd, WazzupLabelMessageStore } from './wazzup-label-messages'
import { parseWazzupLabelChannel, parseWazzupLabelDelivery, WazzupLabelEventStore } from './wazzup-label-event-state'
import { WazzupLabelWebhookQueue, WazzupLabelQueueError } from './wazzup-label-webhook-queue'

const PROVIDER_KEY = 'wazzup_label'
const CAPABILITIES = defineCapabilities({ webhooks: true })
const MAX_CODE = 1024
const MAX_STATE = 1024
const NONCE = /^[A-Za-z0-9_-]{43}$/

export type WazzupLabelRoutesDeps = {
  auth: AuthService
  runtime: IntegrationRuntime
  config: WazzupLabelConfig
  stateSecret: string
  credentialsKeyBase64: string
  now?: () => Date
  /** Test-only substitution; production uses official fixed-host API. */
  exchange?: typeof exchangeWazzupLabelTokens
  /** Test-only substitution; production uses official bounded contacts import. */
  contacts?: (accessToken: string) => Promise<readonly WazzupContact[]>
  subscribe?: typeof subscribeWazzupLabelWebhooks
  unsubscribe?: typeof deleteWazzupLabelWebhooks
  /** Testable fixed-host reconciliation; only authenticated owners can call it. */
  reconcile?: typeof reconcileWazzupLabelWebhooks
  /** Wake the durable webhook queue after HTTP receipt, never do heavy work inline. */
  onWebhookQueued?: (workspaceId: string, connectionId: string) => void
}

/**
 * Wazzup Label customer OAuth, not White Label account/channel management.
 * A provider callback alone NEVER creates a source. The authenticated actor
 * must still own the exact signed workspace; state/replay is durable in the
 * existing tenant repository. Wazzup exposes no account introspection API.
 *
 * This flow only imports contacts *already transferred to Wazzup*. A
 * Supported messaging channels are configured by the customer in Wazzup's
 * own account. Historical data requires separate authorized import, so status
 * remains pending_channel until an authenticated inbound event proves delivery
 * for at least one supported channel (not for every configured channel).
 */
export function registerWazzupLabelRoutes(
  app: Hono<Env>,
  deps: WazzupLabelRoutesDeps,
) {
  const now = deps.now ?? (() => new Date())
  const limiter = new RateLimiter(now, 10, 60_000)
  const snapshot = new WazzupLabelContactSnapshot(deps.credentialsKeyBase64)
  const messages = new WazzupLabelMessageStore(deps.credentialsKeyBase64)
  const eventState = new WazzupLabelEventStore(deps.credentialsKeyBase64)
  const queue = new WazzupLabelWebhookQueue(deps.credentialsKeyBase64)
  const subscribe = deps.subscribe ?? subscribeWazzupLabelWebhooks
  const unsubscribe = deps.unsubscribe ?? deleteWazzupLabelWebhooks
  const reconcile = deps.reconcile ?? reconcileWazzupLabelWebhooks
  const exchange = deps.exchange ?? exchangeWazzupLabelTokens
  const contacts = deps.contacts ?? readWazzupLabelContacts

  const manage = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.runtime.store.listMemberships(userId)).find(
      (m) => m.workspaceId === workspaceId && m.status === 'active',
    )
    // A signed provider grant is never enough to select a workspace.
    if (!membership)
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    if (membership.role !== 'owner')
      throw new HttpError(403, 'PERMISSION_DENIED', 'errors.forbidden')
    const repo = await deps.runtime.store.forWorkspace(workspaceId)
    if ((await repo.getWorkspace()).status !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { repo, userId, workspaceId }
  }

  const live = async (repo: Awaited<ReturnType<typeof deps.runtime.store.forWorkspace>>) =>
    (await repo.listConnections()).find(
      (connection) =>
        connection.providerKey === PROVIDER_KEY &&
        connection.health.status !== 'disconnected',
    )

  app.use('/workspaces/:workspaceId/sources/wazzup-label/*', bodyLimit({
    maxSize: 16 * 1024,
    onError: () => new Response('INVALID_BODY', { status: 413 }),
  }))

  app.post('/workspaces/:workspaceId/sources/wazzup-label/start', async (c) => {
    const { repo, userId, workspaceId } = await manage(c)
    if (!limiter.allow(userId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    if (await live(repo))
      throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    const grant = startWazzupLabelGrant(deps.config, deps.stateSecret, workspaceId, userId, now())
    c.header('Cache-Control', 'no-store')
    return c.json({ authorizeUrl: grant.authorizeUrl, nonce: grant.nonce })
  })

  app.post('/workspaces/:workspaceId/sources/wazzup-label/complete', async (c) => {
    const { repo, workspaceId, userId } = await manage(c)
    if (!limiter.allow(userId))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    const body = await jsonObject(c)
    const code = body['code']
    const token = body['state']
    const nonce = body['nonce']
    if (typeof code !== 'string' || code.length < 1 || code.length > MAX_CODE ||
        Array.from(code).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ||
        typeof token !== 'string' || token.length > MAX_STATE ||
        typeof nonce !== 'string' || !NONCE.test(nonce))
      throw new HttpError(400, 'WAZZUP_LABEL_STATE_INVALID', 'errors.oauthStateInvalid')
    let state: ReturnType<typeof verifyWazzupLabelGrant>
    try {
      state = verifyWazzupLabelGrant(token, deps.stateSecret, userId, nonce, now())
    } catch {
      throw new HttpError(400, 'WAZZUP_LABEL_STATE_INVALID', 'errors.oauthStateInvalid')
    }
    if (state.w !== workspaceId)
      throw new HttpError(400, 'WAZZUP_LABEL_STATE_INVALID', 'errors.oauthStateInvalid')
    // Atomic DB replay before token exchange, not a signed-state-only check.
    try {
      await consumeWazzupLabelGrant(state, repo, now())
    } catch (error) {
      if (error instanceof WazzupLabelStateError)
        throw new HttpError(400, 'WAZZUP_LABEL_STATE_INVALID', 'errors.oauthStateInvalid')
      throw error
    }
    if (await live(repo))
      throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
    const serverPkce = wazzupLabelGrantPkceVerifier(token, deps.stateSecret)
    const granted = await exchange(wazzupLabelCodeExchange(deps.config, code, serverPkce), now())
      .catch((error: unknown) => {
        if (!(error instanceof WazzupLabelExchangeError)) throw error
        // Public errors are static allowlisted categories, not a proxy for
        // response JSON, provider messages, Basic credentials or OAuth codes.
        const errors = {
          partner_access: 'WAZZUP_LABEL_PARTNER_ACCESS_REJECTED',
          authorization_rejected: 'WAZZUP_LABEL_AUTHORIZATION_REJECTED',
          rate_limited: 'WAZZUP_LABEL_RATE_LIMITED',
          upstream_unavailable: 'WAZZUP_LABEL_UPSTREAM_UNAVAILABLE',
          invalid_response: 'WAZZUP_LABEL_RESPONSE_INVALID',
          unexpected_status: 'WAZZUP_LABEL_HTTP_UNEXPECTED',
          invalid_media_type: 'WAZZUP_LABEL_MEDIA_INVALID',
          invalid_json: 'WAZZUP_LABEL_JSON_INVALID',
          invalid_grant: 'WAZZUP_LABEL_GRANT_INVALID',
          response_too_large: 'WAZZUP_LABEL_RESPONSE_TOO_LARGE',
          network: 'WAZZUP_LABEL_NETWORK_FAILED',
        } satisfies Record<WazzupLabelExchangeFailure, string>
        throw new HttpError(
          error.reason === 'rate_limited' ? 503 : 502,
          errors[error.reason],
          'errors.oauthExchangeFailed',
        )
      })
    // Probe all documented contact pages BEFORE a source can appear as ready.
    // Never use /accounts or /channels: these are White Label only.
    const rows = await contacts(granted.accessToken)
    const connectionId = `conn_${randomUUID()}`
    const webhookSecret = randomBytes(32).toString('base64url')
    const callbackUrl = `https://api.aera-platform.ru/v1/webhooks/wazzup-label/${workspaceId}/${connectionId}`
    let subscriptions: Awaited<ReturnType<typeof subscribe>>
    try {
      subscriptions = await subscribe(
        granted.accessToken, callbackUrl, 'Bearer ' + webhookSecret,
      )
    } catch {
      throw new HttpError(502, 'WAZZUP_LABEL_WEBHOOK_FAILED', 'errors.oauthExchangeFailed')
    }
    try {
      return await repo.withCredentialLock('wazzup-label-connection', async () => {
        if (await live(repo))
          throw new HttpError(409, 'SOURCE_ALREADY_CONNECTED', 'errors.conflict')
        const at = now().toISOString()
        const result = await snapshot.save(repo, rows, now())
        const connection: Connection = {
          id: connectionId,
        workspaceId,
        kind: 'auxiliary',
        position: 100 + (await repo.listConnections()).length,
        providerKey: PROVIDER_KEY,
        providerVersion: '2.0.0',
        displayName: 'Wazzup',
        accountDescriptor: 'Customer OAuth consent',
        category: 'sales',
        capabilities: CAPABILITIES,
        // A contacts read does not prove an operational WhatsApp channel.
        health: {
          status: 'degraded',
          errorCount: 0,
          lastApiSuccessAt: at,
        },
        createdAt: at,
      }
      const created = await repo.createConnectionBundle({
        connection,
        credential: deps.runtime.vault.seal(
          { workspaceId, connectionId: connection.id, providerKey: PROVIDER_KEY },
          {
            accessToken: granted.accessToken,
            refreshToken: granted.refreshToken,
            expiresAt: granted.expiresAt,
            webhookSecret,
            webhookSubscriptions: JSON.stringify(subscriptions),
          },
          at,
        ),
        audit: {
          id: randomUUID(),
          actorId: userId,
          action: 'connection_created',
          targetType: 'connection',
          targetId: connection.id,
          at,
          details: {
            providerKey: PROVIDER_KEY,
            state: 'pending_channel',
            contactCount: result.count,
          },
        },
      })
      c.header('Cache-Control', 'no-store')
      return c.json({
        workspaceId,
        connectionId: created.id,
        status: 'pending_channel',
        contactsImported: result.count,
        syncAt: result.syncAt,
      }, 201)
      })
    } catch (error) {
      // If local storage fails, the new provider hook must not remain orphaned.
      await unsubscribe(granted.accessToken, subscriptions).catch(() => false)
      throw error
    }
  })

  app.get('/workspaces/:workspaceId/sources/wazzup-label/status', async (c) => {
    const { repo, workspaceId } = await manage(c)
    const connection = await live(repo)
    c.header('Cache-Control', 'no-store')
    if (!connection) return c.json({ workspaceId, connected: false })
    const contacts = await snapshot.list(repo, 1, 0)
    return c.json({
      workspaceId,
      connected: connection.health.status === 'healthy',
      phase: connection.health.status === 'healthy' ? 'connected' : 'pending_channel',
      connectionId: connection.id,
      contactsImported: contacts.total,
      lastSyncAt: contacts.syncAt,
    })
  })

  app.get('/workspaces/:workspaceId/sources/wazzup-label/contacts', async (c) => {
    const { repo } = await manage(c)
    if (!(await live(repo)))
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const limit = Number(c.req.query('limit') ?? 50)
    const offset = Number(c.req.query('offset') ?? 0)
    try {
      const page = await snapshot.list(repo, limit, offset)
      c.header('Cache-Control', 'no-store, private')
      return c.json(page)
    } catch {
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    }
  })


  app.get('/workspaces/:workspaceId/sources/wazzup-label/messages', async (c) => {
    const { repo } = await manage(c)
    const connection = await live(repo)
    if (!connection)
      throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
    const limit = Number(c.req.query('limit') ?? 50)
    const offset = Number(c.req.query('offset') ?? 0)
    try {
      const page = await messages.list(repo, connection.id, limit, offset)
      c.header('Cache-Control', 'no-store, private')
      return c.json(page)
    } catch {
      throw new HttpError(422, 'VALIDATION_FAILED', 'errors.validation')
    }
  })


  /**
   * Called by the background runner: each event is replayed until its durable
   * business effects commit. Per-connection DB lock serializes with disconnect,
   * and individual stores make replay idempotent.
   */
  const processPending = async (workspaceId: string, connectionId: string): Promise<number> => {
    const repo = await deps.runtime.store.forWorkspace(workspaceId)
    return repo.withCredentialLock('wazzup-label-connection', async () => {
      const initial = await repo.getConnection(connectionId)
      if (!initial || initial.providerKey !== PROVIDER_KEY ||
          initial.health.status === 'disconnected') {
        await queue.clear(repo, connectionId)
        return 0
      }
      return queue.drain(repo, connectionId, async ({ body, receivedAt }) => {
        const at = new Date(receivedAt)
        const event = body['event']
        if (event === 'message.status_update') {
          await eventState.delivery(repo, connectionId, parseWazzupLabelDelivery(body, at), at)
          return
        }
        if (event === 'channel.status_update') {
          await eventState.channels(repo, connectionId, parseWazzupLabelChannel(body, at), at)
        } else if (event === 'message.add') {
          await messages.append(repo, connectionId, parseWazzupLabelMessageAdd(body, at), at)
        } else {
          throw new WazzupLabelQueueError('corrupted')
        }
        // Recompute from authenticated archived inbound + last signed channel
        // status; a disabled channel cannot remain falsely healthy after an
        // unrelated inbound. A channel's mere existence is never proof.
        const received = await messages.listAll(repo, connectionId)
        const provenIds = new Set(received.filter((item) =>
          item.direction === 'inbound').map((item) => item.channelId))
        const states = await eventState.channelStatuses(repo, connectionId)
        const active = [...provenIds].some((id) => {
          const state = states.get(id)
          return state === undefined || state === 'active'
        })
        const fresh = await repo.getConnection(connectionId)
        if (!fresh || fresh.health.status === 'disconnected')
          throw new WazzupLabelQueueError('corrupted')
        const desired = active ? 'healthy' : 'degraded'
        if (fresh.health.status !== desired) {
          await repo.saveConnection({
            ...fresh,
            health: {
              ...fresh.health, status: desired,
              ...(active ? { lastWebhookAt: at.toISOString(), errorCount: 0 } : {}),
            },
          })
        }
      })
    })
  }


  // Explicit owner action: reconcile only subscription IDs encrypted in this
  // exact tenant/source grant. This does not auto-enrol third-party webhooks.
  app.post('/workspaces/:workspaceId/sources/wazzup-label/webhooks/reconcile', async (c) => {
    const { repo, workspaceId } = await manage(c)
    if (!limiter.allow(workspaceId + ':wazzup-reconcile'))
      throw new HttpError(429, 'RATE_LIMITED', 'errors.rateLimited')
    return repo.withCredentialLock('wazzup-label-webhook-receipt', async () =>
      repo.withCredentialLock('wazzup-label-connection', async () => {
        const connection = await live(repo)
        if (!connection) throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
        const ref = { workspaceId, connectionId: connection.id, providerKey: PROVIDER_KEY }
        let stored: Awaited<ReturnType<typeof deps.runtime.vault.get>>
        try { stored = await deps.runtime.vault.get(repo, ref) }
        catch { throw new HttpError(409, 'WAZZUP_LABEL_REAUTHORIZE_REQUIRED', 'errors.conflict') }
        if (typeof stored['webhookSecret'] !== 'string' ||
            typeof stored['webhookSubscriptions'] !== 'string')
          throw new HttpError(409, 'WAZZUP_LABEL_REAUTHORIZE_REQUIRED', 'errors.conflict')
        let saved: Awaited<ReturnType<typeof subscribe>>
        try {
          const decoded: unknown = JSON.parse(stored['webhookSubscriptions'])
          if (!Array.isArray(decoded)) throw new Error('bad list')
          saved = decoded as Awaited<ReturnType<typeof subscribe>>
        } catch {
          throw new HttpError(409, 'WAZZUP_LABEL_REAUTHORIZE_REQUIRED', 'errors.conflict')
        }
        // Messaging also rotates this single-use refresh token. Re-evaluate the
        // latest grant under the SAME source-scoped refresh lock it uses.
        let credentials = stored
        const expires = Date.parse(credentials['expiresAt'] ?? '')
        if (!credentials['accessToken'] || !Number.isFinite(expires) ||
            expires <= now().getTime() + 45_000) {
          credentials = await repo.withCredentialLock(
            'wazzup-label-refresh-' + connection.id, async () => {
              const current = await deps.runtime.vault.get(repo, ref)
              const expiry = Date.parse(current['expiresAt'] ?? '')
              if (current['accessToken'] && Number.isFinite(expiry) &&
                  expiry > now().getTime() + 45_000) return current
              if (typeof current['refreshToken'] !== 'string')
                throw new HttpError(409, 'WAZZUP_LABEL_REAUTHORIZE_REQUIRED', 'errors.conflict')
              let tokens: Awaited<ReturnType<typeof exchange>>
              try {
                tokens = await exchange(
                  wazzupLabelRefresh(deps.config, current['refreshToken']), now(),
                )
              } catch {
                throw new HttpError(502, 'WAZZUP_LABEL_REFRESH_FAILED', 'errors.oauthExchangeFailed')
              }
              const rotated = {
                ...current, accessToken: tokens.accessToken,
                refreshToken: tokens.refreshToken, expiresAt: tokens.expiresAt,
              }
              await deps.runtime.vault.put(repo, ref, rotated, now().toISOString())
              return rotated
            },
          )
        }
        const accessToken = credentials['accessToken']
        if (!accessToken)
          throw new HttpError(409, 'WAZZUP_LABEL_REAUTHORIZE_REQUIRED', 'errors.conflict')
        const callback = 'https://api.aera-platform.ru/v1/webhooks/wazzup-label/' +
          workspaceId + '/' + connection.id
        let subscriptions: Awaited<ReturnType<typeof reconcile>>
        try {
          subscriptions = await reconcile(
            accessToken, callback, 'Bearer ' + stored['webhookSecret'], saved,
          )
        } catch {
          throw new HttpError(502, 'WAZZUP_LABEL_WEBHOOK_RECONCILE_FAILED', 'errors.oauthExchangeFailed')
        }
        // Do not clobber a newer token rotation performed by messaging while
        // the external GET/PATCH/POST reconciliation was in flight.
        await repo.withCredentialLock('wazzup-label-refresh-' + connection.id, async () => {
          const latest = await deps.runtime.vault.get(repo, ref)
          if (latest['webhookSecret'] !== stored['webhookSecret'])
            throw new HttpError(409, 'WAZZUP_LABEL_REAUTHORIZE_REQUIRED', 'errors.conflict')
          await deps.runtime.vault.put(repo, ref, {
            ...latest, webhookSubscriptions: JSON.stringify(subscriptions),
          }, now().toISOString())
        })
        c.header('Cache-Control', 'no-store')
        // No provider credentials, subscription IDs, or callback secret in DTO.
        return c.json({ reconciled: true, events: subscriptions.map((s) => s.event) })
      }),
    )
  })

  // Wazzup sends provider events to this exact public callback with a 256-bit
  // per-connection Bearer secret we registered in the official /v2/webhooks.
  // Never accept a browser session or an account ID in place of that secret.
  app.use('/webhooks/wazzup-label/*', bodyLimit({
    maxSize: 64 * 1024,
    onError: () => new Response('INVALID_BODY', { status: 413 }),
  }))
  app.post('/webhooks/wazzup-label/:workspaceId/:connectionId', async (c) => {
    const workspaceId = c.req.param('workspaceId')
    const connectionId = c.req.param('connectionId')
    let repo: Awaited<ReturnType<typeof deps.runtime.store.forWorkspace>>
    try {
      repo = await deps.runtime.store.forWorkspace(workspaceId)
    } catch {
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    }
    // Receipt and processing use separate locks. A large business batch must not
    // delay Wazzup's HTTP acknowledgement or count as a provider timeout.
    return repo.withCredentialLock('wazzup-label-webhook-receipt', async () => {
      const connection = await repo.getConnection(connectionId)
      if (!connection || connection.providerKey !== PROVIDER_KEY ||
          connection.health.status === 'disconnected')
        throw new HttpError(404, 'CONNECTION_NOT_FOUND', 'errors.connectionNotFound')
      let webhookSecret: string
      try {
        const credentials = await deps.runtime.vault.get(repo, {
          workspaceId, connectionId,
        })
        if (typeof credentials['webhookSecret'] !== 'string')
          throw new Error('Invalid webhook credential')
        webhookSecret = credentials['webhookSecret']
      } catch {
        throw new HttpError(401, 'WEBHOOK_UNAUTHORIZED', 'errors.unauthorized')
      }
      const supplied = c.req.header('authorization') ?? ''
      const expected = 'Bearer ' + webhookSecret
      const left = Buffer.from(supplied)
      const right = Buffer.from(expected)
      if (left.length !== right.length || !timingSafeEqual(left, right))
        throw new HttpError(401, 'WEBHOOK_UNAUTHORIZED', 'errors.unauthorized')
      let body: Record<string, unknown>
      try {
        const contentType = c.req.header('content-type') ?? ''
        if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType))
          throw new Error('Invalid webhook format')
        body = await jsonObject(c)
      } catch {
        throw new HttpError(400, 'WEBHOOK_INVALID', 'errors.invalidBody')
      }
      // Acknowledge only after a durable encrypted receipt. Heavy provider
      // processing is performed by the independent crash-recoverable runner.
      if (body['event'] === 'messages_dump.status_update') return c.json({ ok: true })
      try {
        await queue.accept(repo, connectionId, body, now())
      } catch (error) {
        if (error instanceof WazzupLabelQueueError && error.reason === 'invalid')
          throw new HttpError(400, 'WEBHOOK_INVALID', 'errors.invalidBody')
        // Saturation and database failures must trigger provider retry, not false 200.
        throw new HttpError(503, 'WEBHOOK_RETRY', 'errors.unavailable')
      }
      // A notification failure must not turn an already committed webhook into a
      // false-negative HTTP response; periodic recovery will replay it.
      try { deps.onWebhookQueued?.(workspaceId, connectionId) } catch { /* durable */ }
      return c.json({ ok: true })
    })
  })

  app.post('/workspaces/:workspaceId/sources/wazzup-label/disconnect', async (c) => {
    const { repo, workspaceId, userId } = await manage(c)
    return repo.withCredentialLock('wazzup-label-webhook-receipt', async () =>
      repo.withCredentialLock('wazzup-label-connection', async () => {
      const target = await live(repo)
      if (!target) return c.json({ connected: false })
      // Revoke the callback secret locally even if the external API is down.
      // Subscriptions are best-effort deleted; remote retries then receive 401.
      let remoteSubscriptionsRevoked = false
      try {
        const credentials = await deps.runtime.vault.get(repo, {
          workspaceId, connectionId: target.id,
        })
        const raw = credentials['webhookSubscriptions']
        const subs = typeof raw === 'string' ? JSON.parse(raw) as Awaited<ReturnType<typeof subscribe>> : []
        if (typeof credentials['accessToken'] === 'string' && Array.isArray(subs))
          remoteSubscriptionsRevoked = await unsubscribe(credentials['accessToken'], subs)
      } catch {
        remoteSubscriptionsRevoked = false
      }
      await repo.deleteCredential(target.id)
      await repo.saveConnection({
        ...target,
        health: { ...target.health, status: 'disconnected' },
      })
      await snapshot.clear(repo)
      await messages.clear(repo, target.id)
      await eventState.clear(repo, target.id)
      await queue.clear(repo, target.id)
      await repo.appendAudit({
        id: randomUUID(),
        actorId: userId,
        action: 'connection_removed',
        targetType: 'connection',
        targetId: target.id,
        at: now().toISOString(),
        details: { providerKey: PROVIDER_KEY, localTokensRevoked: true, remoteSubscriptionsRevoked },
      })
      return c.json({ workspaceId, connected: false })
      }),
    )
  })
  return { queue, processPending }

}
