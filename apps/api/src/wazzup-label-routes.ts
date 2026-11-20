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
import { parseWazzupLabelMessageAdd, WazzupLabelMessageStore } from './wazzup-label-messages'
import { parseWazzupLabelChannel, parseWazzupLabelDelivery, WazzupLabelEventStore } from './wazzup-label-event-state'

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
  const subscribe = deps.subscribe ?? subscribeWazzupLabelWebhooks
  const unsubscribe = deps.unsubscribe ?? deleteWazzupLabelWebhooks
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
    return repo.withCredentialLock('wazzup-label-connection', async () => {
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
      const event = body['event']
      // The provider may deliver status/dump events along with inbound messages.
      // They are acknowledged but NEVER count as proof of a working WhatsApp channel.
      if (event === 'messages_dump.status_update')
        return c.json({ ok: true })
      if (event === 'message.status_update') {
        let updates: ReturnType<typeof parseWazzupLabelDelivery>
        try { updates = parseWazzupLabelDelivery(body, now()) }
        catch { throw new HttpError(400, 'WEBHOOK_INVALID', 'errors.invalidBody') }
        // Persist failures must return 5xx to request provider retry, never 200/400.
        await eventState.delivery(repo, connectionId, updates, now())
        return c.json({ ok: true })
      }
      if (event === 'channel.status_update') {
        let updates: ReturnType<typeof parseWazzupLabelChannel>
        try { updates = parseWazzupLabelChannel(body, now()) }
        catch { throw new HttpError(400, 'WEBHOOK_INVALID', 'errors.invalidBody') }
        await eventState.channels(repo, connectionId, updates, now())
        // A previously verified inbound cannot prove current availability after
        // Wazzup reports channel disabled. Keep other proven channels intact.
        const received = await messages.listAll(repo, connectionId)
        const provenIds = new Set(received.filter((item) =>
          item.direction === 'inbound').map((item) => item.channelId))
        if (provenIds.size > 0) {
          const channelStates = await eventState.channelStatuses(repo, connectionId)
          const available = [...provenIds].some((id) => channelStates.get(id) !== 'disabled')
          const targetStatus = available ? 'healthy' : 'degraded'
          if (connection.health.status !== targetStatus)
            await repo.saveConnection({
              ...connection, health: { ...connection.health, status: targetStatus },
            })
        }
        return c.json({ ok: true })
      }
      if (event !== 'message.add')
        throw new HttpError(400, 'WEBHOOK_INVALID', 'errors.invalidBody')
      let verified: ReturnType<typeof parseWazzupLabelMessageAdd>
      try {
        verified = parseWazzupLabelMessageAdd(body, now())
      } catch {
        throw new HttpError(400, 'WEBHOOK_INVALID', 'errors.invalidBody')
      }
      const stored = await messages.append(repo, connectionId, verified, now())
      // Authenticated, deduplicated inbound for any supported Wazzup channel
      // proves delivery of at least one channel, not all channels on the account.
      if (stored.imported > 0 && verified.some((m) => m.direction === 'inbound')) {
        await repo.saveConnection({
          ...connection,
          health: {
            ...connection.health,
            status: 'healthy',
            lastWebhookAt: now().toISOString(),
            errorCount: 0,
          },
        })
      }
      return c.json({ ok: true })
    })
  })

  app.post('/workspaces/:workspaceId/sources/wazzup-label/disconnect', async (c) => {
    const { repo, workspaceId, userId } = await manage(c)
    return repo.withCredentialLock('wazzup-label-connection', async () => {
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
    })
  })
}
