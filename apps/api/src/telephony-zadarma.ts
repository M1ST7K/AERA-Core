import { randomUUID } from 'node:crypto'
import type { AuthService } from '@aera/auth'
import { defineCapabilities, workspaceRoleHasPermission, type Connection } from '@aera/domain'
import type { IntegrationRuntime } from '@aera/integration-runtime'
import type { Context, Hono } from 'hono'
import { bearer, HttpError, type Env } from './http'
import { logMangoCall } from './mango-call-analysis'
import type { MangoCallState } from './mango-office'
import {
  parseZadarmaNotification,
  probeZadarmaCredentials,
  ZADARMA_PROVIDER_KEY,
  isZadarmaBrand,
  ZadarmaError,
  zadarmaCredentials,
} from './zadarma'

const MAX_SECRET = 512
const MAX_WEBHOOK_BODY = 64 * 1024
const CAPABILITIES = defineCapabilities({ webhooks: true })
const ACTOR = 'integration:zadarma'

function secret(value: unknown, field: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (!trimmed || trimmed.length > MAX_SECRET || /[\u0000-\u001f\u007f]/.test(trimmed))
    throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { [field]: 'REQUIRED' })
  return trimmed
}

/**
 * Zadarma (or Novofon, its Russian brand) as the workspace's PBX: the owner pastes the API key and secret, AERA checks them,
 * shows the notification address to paste into Zadarma, then logs calls and feeds the pop-up.
 */
export function registerZadarmaRoutes(
  app: Hono<Env>,
  deps: {
    auth: AuthService
    runtime: IntegrationRuntime
    now?: () => Date
    fetcher?: typeof fetch
    publicBaseUrl?: string
    live?: { record(workspaceId: string, event: MangoCallState): void }
  },
) {
  const now = deps.now ?? (() => new Date())
  const fetcher = deps.fetcher ?? fetch

  const manage = async (c: Context<Env>) => {
    const { userId } = await deps.auth.resolveAccess(bearer(c.req.header('authorization')))
    const workspaceId = c.req.param('workspaceId') ?? ''
    const membership = (await deps.runtime.store.listMemberships(userId)).find(
      (item) => item.workspaceId === workspaceId && item.status === 'active',
    )
    if (!membership || !workspaceRoleHasPermission(membership.role, 'sales.manage'))
      throw new HttpError(
        membership ? 403 : 404,
        membership ? 'PERMISSION_DENIED' : 'WORKSPACE_NOT_FOUND',
        membership ? 'errors.forbidden' : 'errors.workspaceNotFound',
      )
    const repo = await deps.runtime.store.forWorkspace(workspaceId)
    const workspace = await repo.getWorkspace()
    if ((workspace.status ?? 'active') !== 'active')
      throw new HttpError(404, 'WORKSPACE_NOT_FOUND', 'errors.workspaceNotFound')
    return { userId, workspaceId, repo }
  }

  const describe = (workspaceId: string, connection: Connection | undefined) => {
    if (!connection) return { connected: false }
    const webhookPath = `/v1/webhooks/zadarma/${encodeURIComponent(workspaceId)}/${encodeURIComponent(connection.id)}`
    return {
      connected: true,
      provider: ZADARMA_PROVIDER_KEY,
      connectionId: connection.id,
      displayName: connection.displayName,
      status: connection.health.status,
      webhookPath,
      webhookUrl: deps.publicBaseUrl
        ? `${deps.publicBaseUrl.replace(/\/+$/, '')}${webhookPath}`
        : null,
    }
  }

  const live = async (repo: Awaited<ReturnType<typeof deps.runtime.store.forWorkspace>>) =>
    (await repo.listConnections()).find(
      (item) => item.providerKey === ZADARMA_PROVIDER_KEY && item.health.status !== 'disconnected',
    )

  app.get('/workspaces/:workspaceId/telephony/zadarma', async (c) => {
    const { workspaceId, repo } = await manage(c)
    return c.json(describe(workspaceId, await live(repo)))
  })

  app.put('/workspaces/:workspaceId/telephony/zadarma', async (c) => {
    const { workspaceId, userId, repo } = await manage(c)
    const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
    if (!raw || Array.isArray(raw))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation')
    const brand = raw['brand'] === undefined ? 'novofon' : raw['brand']
    if (!isZadarmaBrand(brand))
      throw new HttpError(400, 'VALIDATION_FAILED', 'errors.validation', { brand: 'INVALID' })
    const credentials = {
      key: secret(raw['key'], 'key'),
      secret: secret(raw['secret'], 'secret'),
      brand,
    }
    const name = brand === 'novofon' ? 'Новофон' : 'Zadarma'
    try {
      await probeZadarmaCredentials(credentials, fetcher)
    } catch (error) {
      throw new HttpError(
        422,
        error instanceof ZadarmaError ? error.code : 'ZADARMA_PROBE_FAILED',
        'errors.validation',
      )
    }
    const at = now().toISOString()
    const existing = await live(repo)
    if (existing) {
      await deps.runtime.vault.put(
        repo,
        { workspaceId, connectionId: existing.id, providerKey: ZADARMA_PROVIDER_KEY },
        credentials,
        at,
      )
      const updated: Connection = {
        ...existing,
        displayName: name,
        accountDescriptor: name,
        health: { ...existing.health, status: 'healthy', errorCount: 0, lastApiSuccessAt: at },
      }
      await repo.saveConnection(updated)
      await repo.appendAudit({
        id: randomUUID(),
        actorId: userId,
        action: 'credential_changed',
        targetType: 'connection',
        targetId: existing.id,
        at,
        details: { providerKey: ZADARMA_PROVIDER_KEY },
      })
      return c.json(describe(workspaceId, updated))
    }
    const connections = await repo.listConnections()
    const connection: Connection = {
      id: `conn_${randomUUID()}`,
      workspaceId,
      kind: 'auxiliary',
      position: 100 + connections.length,
      providerKey: ZADARMA_PROVIDER_KEY,
      providerVersion: '1.0.0',
      displayName: name,
      accountDescriptor: name,
      category: 'sales',
      capabilities: CAPABILITIES,
      health: { status: 'healthy', errorCount: 0, lastApiSuccessAt: at },
      createdAt: at,
    }
    const created = await repo.createConnectionBundle({
      connection,
      credential: deps.runtime.vault.seal(
        { workspaceId, connectionId: connection.id, providerKey: ZADARMA_PROVIDER_KEY },
        credentials,
        at,
      ),
      audit: {
        id: randomUUID(),
        actorId: userId,
        action: 'connection_created',
        targetType: 'connection',
        targetId: connection.id,
        at,
        details: { providerKey: ZADARMA_PROVIDER_KEY, kind: 'auxiliary' },
      },
    })
    return c.json(describe(workspaceId, created), 201)
  })

  const connectionFor = async (c: Context<Env>) => {
    const workspaceId = c.req.param('workspaceId') ?? ''
    const connectionId = c.req.param('connectionId') ?? ''
    let repo
    try {
      repo = await deps.runtime.store.forWorkspace(workspaceId)
    } catch {
      return null
    }
    const connection = await repo.getConnection(connectionId)
    if (
      !connection ||
      connection.providerKey !== ZADARMA_PROVIDER_KEY ||
      connection.health.status === 'disconnected'
    )
      return null
    return { workspaceId, connectionId, repo }
  }

  // Zadarma checks a new notification address with GET ?zd_echo=… and expects the value back.
  app.get('/webhooks/zadarma/:workspaceId/:connectionId', async (c) => {
    const echo = c.req.query('zd_echo') ?? ''
    if (!(await connectionFor(c)) || !/^[A-Za-z0-9_-]{1,128}$/.test(echo)) return c.text('', 404)
    return c.text(echo)
  })

  app.post('/webhooks/zadarma/:workspaceId/:connectionId', async (c) => {
    const target = await connectionFor(c)
    if (!target) return c.json({ accepted: false }, 404)
    const body = await c.req.text()
    if (Buffer.byteLength(body, 'utf8') > MAX_WEBHOOK_BODY) return c.json({ accepted: false }, 413)
    let notification
    try {
      const credentials = zadarmaCredentials(
        await deps.runtime.vault.get(target.repo, {
          workspaceId: target.workspaceId,
          connectionId: target.connectionId,
        }),
      )
      notification = parseZadarmaNotification(body, c.req.header('signature'), credentials, now())
    } catch (error) {
      return c.json(
        {
          accepted: false,
          code: error instanceof ZadarmaError ? error.code : 'ZADARMA_WEBHOOK_INVALID',
        },
        401,
      )
    }
    if (notification.kind !== 'events') return c.json({ accepted: true, logged: false }, 200)
    if (notification.call) deps.live?.record(target.workspaceId, notification.call)
    let logged = false
    if (notification.summary)
      logged =
        (await logMangoCall(target.repo, target.connectionId, notification.summary, now(), {
          prefix: 'zadarma',
          actor: ACTOR,
        })) === 'logged'
    return c.json({ accepted: true, logged }, 200)
  })
}
